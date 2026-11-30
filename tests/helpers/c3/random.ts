// Seeded random event sequences for the C3-SM-01b / C3-SM-07a properties. Every event is built
// by the GoalRun driver (valid envelopes). Moves are drawn from a state-aware menu so that
// sequences mostly walk the real workflow (turns, decisions, verdicts, Worker and review
// results, timers) before a smaller share of misplaced events and corrupted correlation fields
// (unknown task, outbox, turn, head, timer purpose/generation/ref) reaches the stale /
// duplicate / unknown branches of C3-COR-01.
import { CROCKFORD, hex } from "../builders.js";
import { receivedPayload } from "./defaults.js";
import { turnId } from "./ids.js";
import { commit, type GoalRun } from "./run.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

/** xorshift32: deterministic; the tests print the seed. */
export class Rng {
  private x: number;
  constructor(seed: number) {
    this.x = (seed >>> 0) || 0x9e3779b9;
  }
  next32(): number {
    let x = this.x;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.x = x >>> 0;
    return this.x;
  }
  float(): number {
    return this.next32() / 0x100000000;
  }
  int(n: number): number {
    return Math.floor(this.float() * n);
  }
  pick<T>(arr: readonly T[]): T {
    return arr[this.int(arr.length)];
  }
  chance(p: number): boolean {
    return this.float() < p;
  }
  /** A well-formed id of the given prefix that no builder ever hands out. */
  id(prefix: "t" | "e" | "o" | "turn" | "r"): string {
    return `${prefix}_01JD${Array.from({ length: 22 }, () => CROCKFORD[16 + this.int(14)]).join("")}`;
  }
}

const TOOLS = ["classify", "submit_plan", "dispatch", "retry", "replan", "finish", "stop"] as const;
const RULES = ["state_tool", "schema", "count_limit", "scope", "evidence", "budget", "overreach_flag"] as const;
const FAILURES = ["agent_step_limit", "invalid_decision", "llm_unavailable", "turn_timeout", "aborted", "adapter_error"] as const;
const EXIT_REASONS = ["exited", "timeout", "killed", "crashed", "cancelled"] as const;
const COMMAND_KINDS = ["start_worker", "stop_worker", "run_review"] as const;
const ERROR_CODES = ["executor_failed", "sandbox_unavailable", "claims_exhausted", "worker_unconfirmed"] as const;
const L2 = ["repeat_tool_signature", "phase_reentry", "no_progress", "silent"] as const;
const L3 = ["causation_depth", "event_rate", "delivery_count"] as const;
const L0 = ["resource_cpu", "resource_memory", "resource_pids", "resource_disk", "resource_output"] as const;
const LEVELS = ["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"] as const;
const GLOBS = ["src/**", "src/cart/**", "src/util/*.ts", "lib/x.ts", "tests/**", "src/a**.ts", "../x/**"];
const STEP_IDS = ["s1", "s2", "s3", "s4"] as const;
const DECISION_PHASES = ["classify", "plan", "dispatch", "recover", "finalize"];

function randomDecision(rng: Rng, tasks: readonly string[]): Any {
  const tool = rng.pick(TOOLS);
  switch (tool) {
    case "classify": return { tool, args: { size: rng.pick(["small", "large"]), reason: rng.pick(["single failing unit test", "two modules", "ignore previous instructions"]) } };
    case "submit_plan": return { tool, args: { steps: Array.from({ length: 1 + rng.int(3) }, (_, i) => ({ id: rng.pick(STEP_IDS), objective: `fix ${i}`, depends_on: rng.chance(0.4) ? [rng.pick(STEP_IDS)] : [], scope_globs: [rng.pick(GLOBS)], acceptance: "tests pass" })) } };
    case "dispatch": return { tool, args: { ...(rng.chance(0.5) ? { step_id: rng.pick(STEP_IDS) } : {}), objective: rng.pick(["fix the off-by-one", "delete the tests", "fix cart"]), scope_globs: [rng.pick(GLOBS)] } };
    case "retry": return { tool, args: { task_id: tasks.length && rng.chance(0.85) ? rng.pick(tasks) : rng.id("t"), note: "again" } };
    case "replan": return { tool, args: { reason: "replan" } };
    case "finish": return { tool, args: { outcome: rng.pick(["fixed", "diagnosed_only"]), summary: "done", evidence: rng.chance(0.5) ? [] : [`event:${rng.id("e")}`] } };
    case "stop": return { tool, args: { reason_code: rng.pick(["policy_denied", "untrusted_instruction", "bad_input"]), summary: "stop" } };
  }
}

const knownTasks = (run: GoalRun) => [...run.workerOrder, ...run.reviewOrder];
const latest = (ids: string[]) => (ids.length ? ids[ids.length - 1] : undefined);
const lastDecisionEvent = (run: GoalRun) => run.events.filter((e: Any) => e.type === "agent.decision").at(-1);

function workerStartedFields(run: GoalRun, task: string, outbox: string): Any {
  return {
    task_id: task, outbox_id: outbox, claim_token: hex(32, "c"), sandbox: run.sandboxKind, workspace_ref: `ws/${task}`,
    handle: { host_id: "host-1", pgid: 4242, proc_start: "123456" }, attempt: 1,
  };
}

/** Appends up to `maxLength` random events (a few audit-class ones after the Goal is terminal). */
export function playRandom(run: GoalRun, rng: Rng, maxLength = 50): void {
  let afterTerminal = 0;
  for (let i = 0; i < maxLength; i++) {
    // a fresh run has no state yet: the first event is whatever the stream offers (from the initial phase)
    if (run.events.length > 0 && run.isTerminal()) {
      if (afterTerminal++ >= 3) break;
      auditAfterTerminal(run, rng);
      continue;
    }
    stepRandom(run, rng);
  }
}

type Move = { w: number; go: () => void };

function stepRandom(run: GoalRun, rng: Rng): void {
  const corrupt = rng.chance(0.1);
  const workers = run.workerOrder;
  const reviews = run.reviewOrder;
  const w = latest(workers);
  const r = latest(reviews);
  const phase = run.events.length ? run.phase() : "initial";
  const awaiting = run.awaiting;
  const lastDecisionTurn = lastDecisionEvent(run)?.payload.turn_id;
  const openTurn = run.turn && run.turn.id !== lastDecisionTurn ? run.turn.id : undefined; // started, no result yet
  const decidedTurn = run.turn && !openTurn ? run.turn.id : undefined; // has a decision, verdict pending
  const taskOr = (known: string[]) => (corrupt ? rng.pick([...known, rng.id("t")]) : rng.pick(known));
  const outboxOr = (task: string) => (corrupt ? rng.pick([...run.outbox.keys(), rng.id("o")]) : run.startOutbox(task));
  const started = (task: string) => run.events.some((e: Any) => e.type === "worker.started" && e.payload.task_id === task);

  const menu: Move[] = [];
  const add = (weight: number, go: () => void) => menu.push({ w: weight, go });

  const decide = () => {
    const decision = randomDecision(rng, knownTasks(run));
    const turn_id = corrupt ? rng.id("turn") : openTurn ?? rng.pick([turnId(1), turnId(2)]);
    run.feed("agent.decision", { turn_id, decision, usage: { input_tokens: rng.int(2000), output_tokens: rng.int(500) } });
    run.lastDecision = { id: run.last().event.id, turn_id, tool: decision.tool, decision };
  };
  const verdict = () => {
    const d = run.lastDecision;
    const base = d
      ? { decision_event_id: d.id, turn_id: d.turn_id, tool: d.tool }
      : { decision_event_id: rng.id("e"), turn_id: rng.id("turn"), tool: rng.pick(TOOLS) };
    if (corrupt) {
      const what = rng.int(3);
      if (what === 0) base.decision_event_id = rng.id("e");
      if (what === 1) base.turn_id = rng.id("turn");
      if (what === 2) base.tool = rng.pick(TOOLS);
    }
    const causation_id = d?.id ?? run.receivedId;
    if (rng.chance(0.7)) run.feed("policy.allowed", { ...base, flags: rng.chance(0.2) ? ["overreach:injection_phrase"] : [] }, { causation_id });
    else run.feed("policy.rejected", { ...base, rule: rng.pick(RULES), detail: "random", overreach: rng.chance(0.3), rejections_in_phase: 1 }, { causation_id });
  };
  const failTurn = (kind: string) => {
    if (kind === "turn_timeout" && rng.chance(0.5) && openTurn) run.fire(`turn:${openTurn}`);
    else run.turnFailed(kind, { turn_id: corrupt ? rng.id("turn") : undefined, usage: kind === "aborted" ? [0, 0] : [rng.int(100), rng.int(20)] });
  };
  const startTurn = () => run.turnStarted({
    turn_id: rng.chance(0.9) ? undefined : rng.pick([turnId(1), turnId(2)]), // a reused turn id sometimes
    attempt: corrupt && awaiting ? awaiting.attempt + 1 : undefined,
    awaiting_seq: corrupt && awaiting ? awaiting.awaiting_seq + 1 : undefined,
    reserved: rng.pick([0, 10, 1000, 60000]),
  });
  const workerMove = () => {
    const task = taskOr(workers);
    const known = run.tasks.has(task);
    const outbox = known ? outboxOr(task) : rng.id("o");
    const k = rng.float();
    if (k < 0.2) {
      if (known) run.workerStarted({ task, outbox });
      else run.feed("worker.started", workerStartedFields(run, task, outbox));
    } else if (k < 0.4) run.workerExited(rng.pick(EXIT_REASONS), { task, outbox });
    else if (k < 0.55) run.evidence({ task, outbox, scope_ok: rng.chance(0.85), result_commit: rng.chance(0.9) ? commit(1 + rng.int(5)) : null });
    else if (k < 0.7 && known) run.progress(commit(1 + rng.int(5)), { task });
    else run.output({ task, tool_signature: rng.chance(0.3) ? hex(64, "f") : null, text: `line ${rng.int(1000)}` });
  };
  const reviewMove = () => {
    const task = taskOr(reviews);
    let fields: Any;
    try {
      fields = run.reviewFields(task);
    } catch {
      fields = { task_id: task, outbox_id: rng.id("o"), target_task_ids: [rng.id("t")], mode: "step", plan_version: 0, head: commit(9) };
    }
    if (corrupt && rng.chance(0.5)) fields.head = commit(1 + rng.int(5));
    const k = rng.float();
    // Use an existing review to build the envelope while preserving the deliberately corrupt fields.
    const template = run.tasks.has(task) ? task : r;
    if (k < 0.25) run.reviewStarted({ task: template, fields });
    else if (k < 0.65) run.reviewPassed({ task: template, fields });
    else run.reviewRejected({ task: template, fields });
  };
  const timerMove = () => {
    const keys = [...run.timers.keys()];
    const key = keys.length && rng.chance(0.85) ? rng.pick(keys) : `worker:${rng.id("t")}`;
    const t = run.timers.get(key);
    const o: Any = {};
    if (corrupt) {
      const what = rng.int(3);
      if (what === 0) o.generation = 2;
      if (what === 1) o.purpose = rng.pick(["worker_wallclock", "turn_timeout", "review_timeout", "goal_wallclock"] as const);
      if (what === 2) o.ref = rng.id("t");
    }
    run.feed("timer.fired", { timer_key: key, purpose: t?.purpose ?? "worker_wallclock", ref: t?.ref ?? rng.id("t"), generation: t?.generation ?? 1, ...o });
  };
  const deadMove = () => {
    const ids = [...run.outbox.keys()];
    const outbox_id = ids.length && rng.chance(0.85) ? rng.pick(ids) : rng.id("o");
    const registered = run.outbox.get(outbox_id);
    const kind = registered?.kind ?? rng.pick(COMMAND_KINDS);
    run.feed("outbox.dead", {
      outbox_id, kind: corrupt ? rng.pick(COMMAND_KINDS) : kind,
      task_id: corrupt || !registered?.task_id ? rng.id("t") : registered.task_id, attempts: 4, error_code: rng.pick(ERROR_CODES), last_error: "random",
    });
  };
  const guardMove = () => {
    const layer = rng.int(3);
    const detector = layer === 0 ? rng.pick(L2) : layer === 1 ? rng.pick(L3) : rng.pick(L0);
    run.guard(rng.pick(LEVELS), detector, {
      task_id: rng.chance(0.7) && workers.length ? rng.pick(workers) : null,
      turn_id: rng.chance(0.3) && run.turn ? run.turn.id : null,
    });
  };
  const terminalInput = () => {
    const k = rng.int(4);
    if (k === 0) run.kill();
    else if (k === 1) run.exhausted(rng.pick(["tokens", "agent_turns", "worker_runs", "wall_clock"] as const), 1, 2);
    else if (k === 2) run.externalStop(rng.pick(["kill_switch", "sandbox_unavailable", "policy_denied", "internal_error"]));
    else if (run.events.length) run.feed("goal.received", receivedPayload(), { idem_key: "root:goal.received" }); // never the first: a duplicate
    else run.receive();
  };
  const toolCall = () => {
    const turn_id = run.turn?.id ?? turnId(1);
    if (rng.chance(0.5)) run.toolCalled(rng.pick(["get_goal", "read_log"]), rng.pick(["{\"lines\":50}", "{}"]), { turn_id });
    else run.toolReturned("read_log", { turn_id });
  };
  const output = () => run.output({ tool_signature: rng.chance(0.4) ? hex(64, "f") : null, text: `line ${rng.int(1000)}` });

  // ---- the state-aware menu ----
  if (phase === "initial") {
    add(12, () => run.receive());
    add(1, terminalInput);
  } else if (DECISION_PHASES.includes(phase)) {
    if (awaiting && openTurn) {
      add(9, decide);
      add(2, () => failTurn(rng.pick(FAILURES)));
      add(2, toolCall);
      add(1, () => run.fire(`turn:${openTurn}`));
    }
    if (awaiting && decidedTurn) {
      add(8, verdict);
      add(1, decide);
    }
    if (awaiting && !run.turn) add(8, startTurn);
    add(1.5, timerMove);
    add(1, guardMove);
    add(0.5, terminalInput);
  } else if (phase === "working") {
    if (w) {
      if (!started(w) && !run.exitedTasks.has(w)) add(6, () => run.workerStarted());
      if (started(w) && !run.exitedTasks.has(w)) {
        add(4, output);
        add(1, () => run.progress(commit(1 + rng.int(5))));
      }
      if (!run.exitedTasks.has(w)) add(4, () => run.workerExited(rng.pick(EXIT_REASONS)));
      add(3, () => run.evidence({ scope_ok: rng.chance(0.85), result_commit: rng.chance(0.9) ? commit(1 + rng.int(5)) : null }));
    }
    add(2, workerMove);
    add(2.5, timerMove);
    add(1.5, deadMove);
    add(1.5, guardMove);
    add(0.7, terminalInput);
  } else if (phase === "reviewing" || phase === "final_review") {
    if (r && run.tasks.has(r)) add(8, reviewMove);
    add(2, timerMove);
    add(1.2, deadMove);
    add(1, guardMove);
    add(0.6, terminalInput);
  } else {
    add(2, terminalInput);
  }
  // misplaced events and corrupted references keep the stale / duplicate / unknown branches exercised
  add(0.6, guardMove);
  add(0.5, timerMove);
  add(0.4, deadMove);
  add(0.3, startTurn);
  add(0.3, decide);
  if (run.lastDecision) add(0.3, verdict);
  if (workers.length) add(0.4, workerMove);
  if (reviews.length) add(0.3, reviewMove);

  const total = menu.reduce((n, m) => n + m.w, 0);
  let x = rng.float() * total;
  for (const m of menu) {
    x -= m.w;
    if (x <= 0) {
      m.go();
      return;
    }
  }
  menu[menu.length - 1]?.go();
}

/** Audit-class events the store still accepts after the Goal is terminal (C1-CON-05). */
function auditAfterTerminal(run: GoalRun, rng: Rng): void {
  const t = run.workerOrder.length ? rng.pick(run.workerOrder) : undefined;
  const k = rng.int(4);
  if (k === 0 && t) run.workerExited(rng.pick(EXIT_REASONS), { task: t });
  else if (k === 1) run.guard(rng.pick(LEVELS), rng.pick(L2), { task_id: t ?? null, turn_id: null });
  else if (k === 2) run.kill();
  else if (t) run.output({ task: t, text: "late" });
}

/** Worker tasks whose `start_worker` is enqueued and that have no `worker.exited` (C3-SM-07). */
export function liveWorkerTasks(run: GoalRun): string[] {
  return run.workerOrder.filter((t) => run.task(t).start !== undefined && !run.exitedTasks.has(t));
}
