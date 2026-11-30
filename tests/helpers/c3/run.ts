// GoalRun: a test driver that plays the caller's (C4's) part around the pure C3 functions.
// It builds valid event envelopes (builders, `03` §5.6), steps each one, and feeds the
// effects back per the single-step semantics of C3-SM-03 (D0 Q-C3-D-06): every `emit` draft
// is completed with storage fields and stepped, every `enqueue` becomes an
// `outbox.enqueued` record (deduplicated by idem_key, R2) and is stepped, in effect order.
// It records timers, commands, tasks and the awaiting decision only from the effects and
// events it sees — never from SUT internals — so later events carry the right correlation
// fields. All state assertions go through `projection`, `allowedTools`, `check`,
// `detectRunaway` and the effects themselves.
import { EVENT_ACTOR, checks, hex } from "../builders.js";
import { indepEventHash, indepGenesisHash, indepPayloadSha256 } from "../jcs.js";
import { C3_BUDGET, C3_LIMITS, type ReceivedOpts, receivedPayload } from "./defaults.js";
import { commandKind, variantOf } from "./effects.js";
import { eventId, killId, outboxId, requestId, turnId } from "./ids.js";
import { DEPS, type Machine, loadMachine, sha256hex } from "./sut.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export const T0 = Date.parse("2026-11-27T10:00:00.000Z");
export const iso = (ms: number) => new Date(ms).toISOString();
/** Distinct synthetic 40-hex commits and 64-hex artifacts. */
export const commit = (n: number) => n.toString(16).padStart(40, "c");
export const artifact = (n: number) => `artifact:${n.toString(16).padStart(64, "d")}`;

export const SMALL_CLASSIFY = () => ({ size: "small", reason: "single failing unit test" });
export const LARGE_CLASSIFY = () => ({ size: "large", reason: "two modules" });
export const SMALL_DISPATCH = () => ({ objective: "fix the off-by-one in src/cart.ts", scope_globs: ["src/**"] });
export const FINISH = () => ({ outcome: "fixed", summary: "tests pass again", evidence: [] as string[] });
export const PLAN2 = () => ({
  steps: [
    { id: "s1", objective: "fix parser", depends_on: [], scope_globs: ["src/parser/**"], acceptance: "parser tests pass" },
    { id: "s2", objective: "fix printer", depends_on: ["s1"], scope_globs: ["src/printer/**"], acceptance: "printer tests pass" },
  ],
});
export const LARGE_DISPATCH = (step: "s1" | "s2" | "s3" | "s4", glob?: string, objective?: string) => ({
  step_id: step, objective: objective ?? `work on ${step}`,
  scope_globs: [glob ?? (step === "s1" ? "src/parser/**" : step === "s2" ? "src/printer/**" : `src/${step}/**`)],
});

export interface StepRecord {
  index: number; // position of `event` in run.events
  event: Any;
  stateAfterStep: Any; // immediate result before any emitted event is folded
  effects: Any[]; // direct effects of this step
  cascade: StepRecord[]; // records of the events fed back from these effects, in order
  /** True when the event is an `emit` draft completed with the test's storage fields (C3-SM-10a). */
  fromDraft?: boolean;
}

/** Direct effects of a record followed by those of its cascade, depth-first. */
export function deepEffects(r: StepRecord): Any[] {
  return [...r.effects, ...r.cascade.flatMap(deepEffects)];
}
/** Every event in the record tree (the record's own event first). */
export function deepEvents(r: StepRecord): Any[] {
  return [r.event, ...r.cascade.flatMap(deepEvents)];
}

export interface TaskInfo {
  task_id: string;
  role: "worker" | "reviewer";
  created: Any; // task.created payload
  start?: string; // start_worker outbox id
  runReview?: Any; // run_review payload
  reviewOutbox?: string;
  attempt: number;
}

export interface RunOpts extends ReceivedOpts {
  /** Extra fields merged into `deps` (C3-SM-05a). */
  extraDeps?: Any;
  goal_id?: string;
}

export class GoalRun {
  readonly m: Machine;
  readonly deps: Any;
  readonly goalId: string;
  state: Any = undefined;
  events: Any[] = [];
  records: StepRecord[] = []; // records[i] belongs to events[i]
  clock = T0; // ms; every event without an explicit time is one `tick` after the previous one
  tick = 1000;
  awaiting: { phase: string; attempt: number; awaiting_seq: number; allowed_tools: string[] } | null = null;
  timers = new Map<string, { purpose: string; ref: string; generation: number; status: "active" | "cancelled" | "fired" }>();
  outbox = new Map<string, { kind: string; task_id: string | null; idem_key: string }>();
  byIdem = new Map<string, string>();
  tasks = new Map<string, TaskInfo>();
  workerOrder: string[] = [];
  reviewOrder: string[] = [];
  turn: { id: string; phase: string; attempt: number; awaiting_seq: number } | null = null;
  lastDecision: { id: string; turn_id: string; tool: string; decision: Any } | null = null;
  rejectionsInPhase = 0;
  toolSteps = new Map<string, number>();
  private nTurn = 0;
  private nOutbox = 0;
  private nCommit = 0;
  private prevHash: string | null = null;
  receivedId = "";
  limits: Any;
  budget: Any;
  sandboxKind = "worktree";

  constructor(m: Machine, deps: Any, goalId: string) {
    this.m = m;
    this.deps = deps;
    this.goalId = goalId;
  }

  /** Loads the SUT, creates a run and steps `goal.received`. */
  static async start(o: RunOpts = {}): Promise<GoalRun> {
    const run = new GoalRun(await loadMachine(), { ...DEPS, ...(o.extraDeps ?? {}) }, o.goal_id ?? "g_01JDG000000000000000000001");
    run.receive(o);
    return run;
  }

  /** A run whose machine is loaded but with no event stepped yet. */
  static async empty(o: { extraDeps?: Any; goal_id?: string } = {}): Promise<GoalRun> {
    return new GoalRun(await loadMachine(), { ...DEPS, ...(o.extraDeps ?? {}) }, o.goal_id ?? "g_01JDG000000000000000000001");
  }

  // ---------- envelopes ----------

  private seal(env: Any): Any {
    const payload_sha256 = indepPayloadSha256(env.payload);
    const prev_hash = this.prevHash ?? indepGenesisHash(this.goalId);
    const out = { ...env, payload_sha256, prev_hash };
    out.hash = indepEventHash(out);
    this.prevHash = out.hash;
    return out;
  }

  /** A complete envelope for the next goal_seq (ts = current clock). */
  envelope(type: string, payload: Any, env: Any = {}): Any {
    const seq = this.events.length + 1;
    const id = eventId(seq + this.idOffset);
    return this.seal({
      tenant_id: "default", goal_id: this.goalId, goal_seq: seq, id, ts: iso(this.clock),
      task_id: typeof payload?.task_id === "string" ? payload.task_id : null,
      causation_id: type === "goal.received" ? null : (this.receivedId || null),
      type, v: 1, actor: (EVENT_ACTOR as Any)[type]?.ok ?? "host", payload, idem_key: `${type}:${seq}`,
      ...env,
    });
  }
  /** Shifts generated event ids (a second run whose ids must not collide with the first). */
  idOffset = 0;

  /** Completes an emitted draft with the storage fields the test assigns (C3-SM-10a). */
  completeDraft(draft: Any): Any {
    const seq = this.events.length + 1;
    return this.seal({ tenant_id: "default", goal_id: this.goalId, goal_seq: seq, id: eventId(seq + this.idOffset), ts: iso(this.clock), ...draft });
  }

  // ---------- stepping ----------

  /** Steps an already built envelope, then feeds back its effects (cascade). */
  stepEnvelope(event: Any): StepRecord {
    const index = this.events.length;
    this.events.push(event);
    this.observeEvent(event);
    // The initial state is the rehydration of the empty log (QUESTION Q-T-03).
    if (index === 0 && this.state === undefined) this.state = this.m.Goal.rehydrate([], this.deps);
    const out = this.m.step(this.state, event, this.deps);
    this.state = out.state;
    const rec: StepRecord = { index, event, stateAfterStep: out.state, effects: out.effects ?? [], cascade: [] };
    this.records[index] = rec;
    if (this.skipCascade) {
      this.held.push(...rec.effects);
      return rec;
    }
    for (const e of rec.effects) {
      const child = this.applyEffect(e, event);
      if (child) rec.cascade.push(child);
    }
    return rec;
  }

  /** Builds and steps an event; `at` sets the clock (ms since T0) before building it. */
  feed(type: string, payload: Any, env: Any = {}, at?: number): StepRecord {
    this.clock = at === undefined ? this.clock + this.tick : T0 + at;
    return this.stepEnvelope(this.envelope(type, payload, env));
  }

  /**
   * Steps an event without feeding its effects back. Only for rows whose precondition is a
   * caller that has not yet folded a cascade (for example C3-SM-03c [budget-over-second]:
   * the decision that exhausts tokens, then its policy verdict before the cascade). The
   * dropped effects are recorded in `held` so a test can show what the caller discarded.
   */
  feedNoCascade(type: string, payload: Any, env: Any = {}): StepRecord {
    this.clock += this.tick;
    this.skipCascade = true;
    try {
      return this.stepEnvelope(this.envelope(type, payload, env));
    } finally {
      this.skipCascade = false;
    }
  }
  /** Effects produced by `feedNoCascade` steps that were never fed back. */
  held: Any[] = [];
  private skipCascade = false;

  /** Moves the clock to `ms` since T0 without stepping anything. */
  jump(ms: number): this {
    this.clock = T0 + ms;
    return this;
  }

  private observeEvent(ev: Any): void {
    if (ev.type === "goal.received") {
      this.receivedId = ev.id;
      this.limits = ev.payload.limits_snapshot;
      this.budget = ev.payload.budget;
      this.sandboxKind = ev.payload.sandbox_kind;
    }
    if (ev.type === "task.created") this.registerTask(ev.payload);
    if (ev.type === "outbox.enqueued") {
      const p = ev.payload;
      this.outbox.set(p.outbox_id, { kind: p.kind, task_id: p.task_id, idem_key: p.idem_key });
      this.byIdem.set(p.idem_key, p.outbox_id);
      const t = p.task_id ? this.tasks.get(p.task_id) : undefined;
      if (t && p.kind === "start_worker" && !t.start) t.start = p.outbox_id;
      if (t && p.kind === "run_review" && !t.reviewOutbox) t.reviewOutbox = p.outbox_id;
    }
    if (ev.type === "worker.exited" && typeof ev.payload?.task_id === "string") this.exitedTasks.add(ev.payload.task_id);
    if (ev.type === "timer.fired") {
      const t = this.timers.get(ev.payload.timer_key);
      if (t && t.status === "active") t.status = "fired";
    }
  }

  /** Worker tasks with a `worker.exited` event in the log (any reason). */
  exitedTasks = new Set<string>();

  private registerTask(p: Any): void {
    if (this.tasks.has(p.task_id)) return;
    this.tasks.set(p.task_id, { task_id: p.task_id, role: p.role, created: p, attempt: p.attempt });
    (p.role === "worker" ? this.workerOrder : this.reviewOrder).push(p.task_id);
  }

  private applyEffect(e: Any, trigger: Any): StepRecord | null {
    switch (variantOf(e)) {
      case "need_decision":
        if (e.attempt === 1) this.rejectionsInPhase = 0; // a phase entry (or an aborted re-run of attempt 1)
        this.awaiting = { phase: e.phase, attempt: e.attempt, awaiting_seq: e.awaiting_seq, allowed_tools: e.allowed_tools };
        return null;
      case "schedule_timer": {
        const prev = this.timers.get(e.key);
        this.timers.set(e.key, { purpose: e.purpose, ref: e.ref, generation: (prev?.generation ?? 0) + 1, status: "active" });
        return null;
      }
      case "cancel_timer": {
        const t = this.timers.get(e.key);
        if (t) t.status = "cancelled";
        return null;
      }
      case "emit": {
        const child = this.stepEnvelope(this.completeDraft(e.draft));
        child.fromDraft = true;
        return child;
      }
      case "enqueue": {
        if (commandKind(e) === "run_review") {
          const t = this.tasks.get(e.task_id ?? e.payload?.task_id);
          if (t) t.runReview = e.payload;
        }
        if (this.byIdem.has(e.idem_key)) return null; // same key, pending: duplicate (R2)
        const oid = outboxId(++this.nOutbox + this.idOffset);
        // A stop command enqueued because of `operator.kill` is "kill 入队产生的": its causation is
        // the goal.received id (C1-CON-03); every other command is caused by the event that produced it.
        const causation_id = trigger.type === "operator.kill" ? this.receivedId : trigger.id;
        const env = this.envelope("outbox.enqueued", { outbox_id: oid, kind: commandKind(e), task_id: e.task_id ?? e.payload?.task_id ?? null, idem_key: e.idem_key }, {
          causation_id, idem_key: `${trigger.id}:outbox.enqueued:${e.idem_key}`,
        });
        return this.stepEnvelope(env);
      }
    }
  }

  // ---------- views ----------

  proj(): Any {
    return this.m.projection(this.state);
  }
  phase(): string {
    return this.proj().state;
  }
  tools(): string[] {
    return this.m.allowedTools(this.state);
  }
  /** The latest Worker task (or the n-th, 0-based). */
  worker(n?: number): string {
    const id = n === undefined ? this.workerOrder[this.workerOrder.length - 1] : this.workerOrder[n];
    if (!id) throw new Error("no Worker task.created was emitted");
    return id;
  }
  review(n?: number): string {
    const id = n === undefined ? this.reviewOrder[this.reviewOrder.length - 1] : this.reviewOrder[n];
    if (!id) throw new Error("no review task.created was emitted");
    return id;
  }
  task(id: string): TaskInfo {
    const t = this.tasks.get(id);
    if (!t) throw new Error(`unknown task ${id}`);
    return t;
  }
  taskView(id: string): Any {
    return (this.proj().tasks ?? []).find((t: Any) => (t.id ?? t.task_id) === id);
  }
  startOutbox(task = this.worker()): string {
    const o = this.task(task).start;
    if (!o) throw new Error(`no start_worker enqueued for ${task}`);
    return o;
  }
  outboxFor(idemKey: string): string {
    const o = this.byIdem.get(idemKey);
    if (!o) throw new Error(`no command with idem_key ${idemKey}`);
    return o;
  }
  last(): StepRecord {
    return this.records[this.records.length - 1];
  }
  newCommit(): string {
    return commit(++this.nCommit);
  }
  /** Rehydrates a fresh state from (a prefix of) this run's log. */
  rehydrate(upTo = this.events.length): Any {
    return this.m.Goal.rehydrate(this.events.slice(0, upTo), this.deps);
  }
  isTerminal(): boolean {
    return ["finished", "stopped"].includes(this.phase());
  }
  /** `detectRunaway(state, limits, now_ts)` with `nowMs` = ms since T0 (default: the current clock). */
  detect(nowMs = this.clock - T0): Any {
    return this.m.detectRunaway(this.state, this.limits, iso(T0 + nowMs));
  }
  /** Every direct effect of every stepped event (cascaded events included), in event order. */
  allEffects(): Any[] {
    return this.records.flatMap((r) => r.effects);
  }
  /** The envelopes that were `emit` drafts, completed with the test's storage fields. */
  draftEnvelopes(): Any[] {
    return this.records.filter((r) => r.fromDraft).map((r) => r.event);
  }
  /** The `goal.stopped` draft of the first stop in the log, if any. */
  stoppedDraft(): Any | undefined {
    return this.records.flatMap((r) => r.effects).find((e: Any) => variantOf(e) === "emit" && e.draft?.type === "goal.stopped")?.draft;
  }

  // ---------- event shortcuts ----------

  receive(o: ReceivedOpts = {}, at?: number): StepRecord {
    return this.feed("goal.received", receivedPayload(o), { idem_key: "root:goal.received" }, at ?? 0);
  }

  /** `agent.turn.started` matching the awaiting decision unless overridden. */
  turnStarted(o: { turn_id?: string; reserved?: number; phase?: string; attempt?: number; awaiting_seq?: number } = {}): StepRecord {
    const a = this.awaiting;
    const t = {
      id: o.turn_id ?? turnId(++this.nTurn + this.idOffset),
      phase: o.phase ?? a?.phase ?? "classify",
      attempt: o.attempt ?? a?.attempt ?? 1,
      awaiting_seq: o.awaiting_seq ?? a?.awaiting_seq ?? 1,
    };
    this.turn = t;
    return this.feed("agent.turn.started", {
      turn_id: t.id, phase: t.phase, attempt: t.attempt, awaiting_seq: t.awaiting_seq, prompt_version: "p1",
      reserved_tokens: o.reserved ?? Math.min(60000, this.budget?.max_tokens ?? 60000),
    });
  }

  decide(tool: string, args: Any, o: { usage?: [number, number]; turn_id?: string } = {}): StepRecord {
    const turn_id = o.turn_id ?? this.turn?.id ?? turnId(1);
    const decision = { tool, args };
    const [input_tokens, output_tokens] = o.usage ?? [1000, 100];
    const rec = this.feed("agent.decision", { turn_id, decision, usage: { input_tokens, output_tokens } });
    this.lastDecision = { id: rec.event.id, turn_id, tool, decision };
    return rec;
  }

  /** Like `decide`, but the decision's own cascade is not folded (see `feedNoCascade`). */
  decideNoCascade(tool: string, args: Any, o: { usage?: [number, number]; turn_id?: string } = {}): StepRecord {
    const turn_id = o.turn_id ?? this.turn?.id ?? turnId(1);
    const decision = { tool, args };
    const [input_tokens, output_tokens] = o.usage ?? [1000, 100];
    const rec = this.feedNoCascade("agent.decision", { turn_id, decision, usage: { input_tokens, output_tokens } });
    this.lastDecision = { id: rec.event.id, turn_id, tool, decision };
    return rec;
  }

  allow(o: { flags?: string[]; decision_event_id?: string; turn_id?: string; tool?: string } = {}): StepRecord {
    const d = this.lastDecision;
    return this.feed("policy.allowed", {
      decision_event_id: o.decision_event_id ?? d?.id, turn_id: o.turn_id ?? d?.turn_id, tool: o.tool ?? d?.tool, flags: o.flags ?? [],
    }, { causation_id: d?.id ?? this.receivedId });
  }

  reject(rule: string, detail: string, o: { overreach?: boolean } = {}): StepRecord {
    const d = this.lastDecision;
    this.rejectionsInPhase += 1;
    return this.feed("policy.rejected", {
      decision_event_id: d?.id, turn_id: d?.turn_id, tool: d?.tool, rule, detail, overreach: o.overreach ?? false,
      rejections_in_phase: this.rejectionsInPhase,
    }, { causation_id: d?.id ?? this.receivedId });
  }

  /** One full allowed decision: turn, decision, policy.allowed. Returns the policy record. */
  agent(tool: string, args: Any, o: { usage?: [number, number]; reserved?: number; flags?: string[] } = {}): StepRecord {
    this.turnStarted({ reserved: o.reserved });
    this.decide(tool, args, { usage: o.usage });
    return this.allow({ flags: o.flags });
  }

  /** One rejected decision: turn, decision, policy.rejected. Returns the policy record. */
  agentRejected(tool: string, args: Any, rule: string, detail: string, o: { overreach?: boolean; usage?: [number, number] } = {}): StepRecord {
    this.turnStarted();
    this.decide(tool, args, { usage: o.usage });
    return this.reject(rule, detail, o);
  }

  /**
   * One decision judged by the real `check`, in C4's order (design D-3 §3): append
   * `agent.decision` → step it (billing; a cascade may stop the Goal) → if not terminal call
   * `check` on that state → append `policy.allowed` / `policy.rejected` → step.
   */
  agentChecked(tool: string, args: Any, o: { usage?: [number, number]; reserved?: number; schema_ok?: boolean } = {}): { record: StepRecord; result: Any } {
    this.turnStarted({ reserved: o.reserved });
    const dec = this.decide(tool, args, { usage: o.usage });
    if (this.isTerminal()) return { record: dec, result: null };
    const result = this.checkNow(tool, args, o.schema_ok);
    const record = result.allow
      ? this.allow({ flags: result.flags })
      : this.reject(result.rule, result.detail, { overreach: result.overreach });
    return { record, result };
  }

  /** `check(state, {tool, args}, {schema_ok: true, …})` on the current state, without stepping anything. */
  checkNow(tool: string, args: Any, schema_ok = true, schema_errors?: Array<{ path: string; code: string }>): Any {
    return this.m.check(this.state, { tool, args }, schema_errors ? { schema_ok, schema_errors } : { schema_ok });
  }

  turnFailed(kind: string, o: { usage?: [number, number]; turn_id?: string; phase?: string } = {}): StepRecord {
    const [input_tokens, output_tokens] = o.usage ?? [500, 50];
    return this.feed("agent.turn.failed", {
      turn_id: o.turn_id ?? this.turn?.id, phase: o.phase ?? this.turn?.phase ?? this.awaiting?.phase ?? "classify", kind,
      detail: `turn failed: ${kind}`, invalid_args_preview: null, usage: { input_tokens, output_tokens },
    });
  }

  toolCalled(tool: string, argsPreview: string, o: { turn_id?: string } = {}): StepRecord {
    const turn_id = o.turn_id ?? this.turn?.id ?? turnId(1);
    const n = (this.toolSteps.get(turn_id) ?? 0) + 1;
    this.toolSteps.set(turn_id, n);
    return this.feed("agent.tool.called", { turn_id, step: Math.min(n, 8), tool, args_preview: argsPreview });
  }

  toolReturned(tool: string, o: { turn_id?: string; step?: number; ok?: boolean; artifact?: string } = {}): StepRecord {
    const turn_id = o.turn_id ?? this.turn?.id ?? turnId(1);
    return this.feed("agent.tool.returned", {
      turn_id, step: o.step ?? Math.min(this.toolSteps.get(turn_id) ?? 1, 8), tool, ok: o.ok ?? true, result_preview: "ok",
      ...(o.artifact ? { artifact: o.artifact } : {}),
    });
  }

  workerStarted(o: { task?: string; outbox?: string } = {}): StepRecord {
    const task = o.task ?? this.worker();
    const t = this.task(task);
    return this.feed("worker.started", {
      task_id: task, outbox_id: o.outbox ?? this.startOutbox(task), claim_token: hex(32, "c"), sandbox: this.sandboxKind,
      workspace_ref: t.created.workspace_ref, handle: { host_id: "host-1", pgid: 4242, proc_start: "123456" }, attempt: t.attempt,
    });
  }

  workerExited(reason: string, o: { task?: string; outbox?: string; exit_code?: number | null; signal?: string | null } = {}): StepRecord {
    const task = o.task ?? this.worker();
    const defaults: Record<string, { exit_code: number | null; signal: string | null }> = {
      exited: { exit_code: 0, signal: null }, crashed: { exit_code: 1, signal: null },
      timeout: { exit_code: null, signal: "SIGTERM" }, killed: { exit_code: null, signal: "SIGTERM" }, cancelled: { exit_code: null, signal: null },
    };
    const d = defaults[reason] ?? { exit_code: null, signal: null };
    return this.feed("worker.exited", {
      task_id: task, outbox_id: o.outbox ?? this.startOutbox(task),
      exit_code: o.exit_code !== undefined ? o.exit_code : d.exit_code,
      signal: o.signal !== undefined ? o.signal : d.signal, reason, duration_ms: 30000, detail: `worker ${reason}`,
    });
  }

  evidence(o: { task?: string; outbox?: string; scope_ok?: boolean; result_commit?: string | null; diff_artifact?: string | null; out_of_scope?: string[] } = {}): StepRecord {
    const task = o.task ?? this.worker();
    const scopeOk = o.scope_ok ?? true;
    return this.feed("task.evidence", {
      task_id: task, outbox_id: o.outbox ?? this.startOutbox(task),
      diff_artifact: o.diff_artifact !== undefined ? o.diff_artifact : artifact(this.workerOrder.indexOf(task) + 1),
      files: [{ path: scopeOk ? "src/cart.ts" : "package.json", added: 1, removed: 1 }],
      scope_ok: scopeOk, out_of_scope: o.out_of_scope ?? (scopeOk ? [] : ["package.json"]),
      result_commit: o.result_commit !== undefined ? o.result_commit : scopeOk ? this.newCommit() : null, argv_artifact: null,
      worker_report: { subtype: "success", num_turns: 3, cost_usd: 0.1 },
    });
  }

  output(o: { task?: string; tool_signature?: string | null; text?: string; artifact?: string } = {}): StepRecord {
    const task = o.task ?? this.worker();
    return this.feed("worker.output", {
      task_id: task, line_no: this.events.length, stream: "stdout", text: o.text ?? `line ${this.events.length}`, truncated: false,
      tool_signature: o.tool_signature ?? null,
      ...(o.artifact ? { artifact: o.artifact } : {}),
    });
  }

  progress(treeHash: string, o: { task?: string; sample_seq?: number } = {}): StepRecord {
    const task = o.task ?? this.worker();
    return this.feed("worker.progress", {
      task_id: task, outbox_id: this.startOutbox(task), sample_seq: o.sample_seq ?? this.events.length, tree_hash: treeHash, changed_files: 1,
    });
  }

  /** Fields every `review.*` carries, from the run_review command of the review task. */
  reviewFields(task = this.review()): Any {
    const t = this.task(task);
    const rr = t.runReview;
    if (!rr || !t.reviewOutbox) throw new Error(`no run_review enqueued for ${task}`);
    return { task_id: task, outbox_id: t.reviewOutbox, target_task_ids: rr.target_task_ids, mode: rr.mode, plan_version: rr.plan_version, head: rr.head };
  }
  reviewStarted(o: Any = {}): StepRecord {
    return this.feed("review.started", { ...this.reviewFields(o.task), ...o.fields });
  }
  reviewPassed(o: Any = {}): StepRecord {
    return this.feed("review.passed", { ...this.reviewFields(o.task), checks: checks(), ...o.fields });
  }
  reviewRejected(o: Any = {}): StepRecord {
    return this.feed("review.rejected", {
      ...this.reviewFields(o.task), checks: checks(["tests_untouched"]), failed: ["tests_untouched"], outcome: "checks_failed", ...o.fields,
    });
  }

  /** `timer.fired` for a scheduled key (purpose/ref/generation from the schedule effect), or for an arbitrary key when `o.purpose` is given. */
  fire(key: string, o: Any = {}, at?: number): StepRecord {
    const t = this.timers.get(key);
    if (!t && !o.purpose) throw new Error(`timer ${key} was never scheduled`);
    return this.feed("timer.fired", { timer_key: key, purpose: t?.purpose, ref: t?.ref, generation: t?.generation ?? 1, ...o }, {}, at);
  }

  kill(): StepRecord {
    return this.feed("operator.kill", { scope: "goal", request_id: requestId(1), kill_id: killId(1) }, { actor: "operator:operator" });
  }

  dead(kind: "start_worker" | "stop_worker" | "run_review", errorCode: string, o: { task?: string; outbox?: string; kind?: string } = {}): StepRecord {
    const task = o.task ?? (kind === "run_review" ? this.review() : this.worker());
    const oid = o.outbox ?? (kind === "start_worker" ? this.startOutbox(task)
      : kind === "run_review" ? this.task(task).reviewOutbox : this.byIdem.get(`stop_worker:${task}`) ?? this.byIdem.get(`stop_worker:${task}:kill`));
    return this.feed("outbox.dead", {
      outbox_id: oid, kind: o.kind ?? kind, task_id: task, attempts: 4, error_code: errorCode, last_error: `command dead: ${errorCode}`,
    });
  }

  guard(level: string, detector: string, o: { task_id?: string | null; turn_id?: string | null; observed?: number; threshold?: number } = {}): StepRecord {
    return this.feed("guard.escalated", {
      level, detector,
      task_id: o.task_id !== undefined ? o.task_id : this.workerOrder.length ? this.worker() : null,
      turn_id: o.turn_id ?? null, observed: o.observed ?? 9, threshold: o.threshold ?? 8, detail: `${detector} ${level}`,
    });
  }

  /** A `goal.stopped` written outside the state machine (C7's isolation precheck, R5①). */
  externalStop(reason: string, summary = `${reason}: stopped outside the state machine`): StepRecord {
    return this.feed("goal.stopped", { reason, summary, side_effects: [] });
  }

  exhausted(dimension: string, limit: number, spent: number): StepRecord {
    return this.feed("budget.exhausted", { dimension, limit, spent });
  }

  // ---------- flows to reach a phase (small) ----------

  toDispatch(): this {
    this.agent("classify", SMALL_CLASSIFY());
    return this;
  }
  toWorking(args: Any = SMALL_DISPATCH()): this {
    if (this.phase() === "classify") this.toDispatch();
    this.agent("dispatch", args);
    return this;
  }
  toRunning(): this {
    if (this.phase() !== "working") this.toWorking();
    this.workerStarted();
    return this;
  }
  toExited(): this {
    this.toRunning();
    this.workerExited("exited");
    return this;
  }
  toReviewing(): this {
    this.toExited();
    this.evidence();
    return this;
  }
  toReviewRunning(): this {
    this.toReviewing();
    this.reviewStarted();
    return this;
  }
  toFinalize(): this {
    this.toReviewRunning();
    this.reviewPassed();
    return this;
  }
  toFinished(): this {
    this.toFinalize();
    this.agent("finish", FINISH());
    return this;
  }
  /** small: review of the first task rejected → recover (fresh). */
  toRecoverAfterReject(): this {
    this.toReviewRunning();
    this.reviewRejected();
    return this;
  }
  /** One worker attempt that reaches review and is rejected (from dispatch/recover). */
  attemptRejected(): this {
    this.workerStarted();
    this.workerExited("exited");
    this.evidence();
    this.reviewStarted();
    this.reviewRejected();
    return this;
  }

  // ---------- flows (large; needs `start({large: true})`) ----------

  toPlan(): this {
    this.agent("classify", LARGE_CLASSIFY());
    return this;
  }
  toLargeDispatch(plan: Any = PLAN2()): this {
    if (this.phase() === "classify") this.toPlan();
    this.agent("submit_plan", plan);
    return this;
  }
  /** Dispatches a step and runs it through a passed step review. */
  passStep(step: "s1" | "s2" | "s3" | "s4", glob?: string): this {
    this.agent("dispatch", LARGE_DISPATCH(step, glob));
    this.workerStarted();
    this.workerExited("exited");
    this.evidence();
    this.reviewStarted();
    this.reviewPassed();
    return this;
  }
  /** Dispatches a step whose Worker exits with `reason` (→ recover). */
  failStep(step: "s1" | "s2" | "s3" | "s4", reason = "crashed", glob?: string): this {
    this.agent("dispatch", LARGE_DISPATCH(step, glob));
    this.workerStarted();
    this.workerExited(reason);
    return this;
  }
}

export const DEFAULTS = { budget: C3_BUDGET, limits: C3_LIMITS };
export { sha256hex };
