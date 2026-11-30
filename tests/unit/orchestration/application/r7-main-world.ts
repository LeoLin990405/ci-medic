// R7 composition-root subprocess world: in-memory upstream doubles for `src/main.ts`.
// Every upstream call is appended as one JSON line to `R7_WORLD_LOG`, so the parent test
// observes the real start-up, exit code, claim, settlement and disposal of a real child.
// The doubles publish the same names the frozen upstream entries publish:
//   infra       -> EventStoreFactory.create(kind, config)                (C2-FACT-01)
//   orchestration-> Goal.rehydrate(events, deps), step(state, event, deps), projection(state),
//                  emergencyStop(facts, reason, summary), Policy.check, detectRunaway (C3)
//   reasoning   -> AgentRuntimeFactory (C1 factory, kinds pi/scripted/fake), ContextBuilder (C5)
//   execution / -> CommandExecutorFactories: { [executor kind]: C1 Factory<CommandExecutor> }
//   review
import { appendFileSync } from "node:fs";
import { createFactory, type Factory } from "../../../../src/shared-kernel/index.js";
import type { CommandExecutor, ExecutorKind } from "../../../../src/orchestration/ports/command-executor.js";

export const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
export const OUTBOX = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
export const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
export const EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FBV";

const LOG = process.env["R7_WORLD_LOG"] ?? "";

export function log(call: Record<string, unknown>): void {
  if (LOG !== "") appendFileSync(LOG, `${JSON.stringify(call)}\n`);
}

const STARTED = { type: "worker.started", task_id: TASK, outbox_id: OUTBOX, pid: 4242, handle: "h-1" };
// A complete C1 result: the key is the one C1-CON-07 fixes for the Task's start_worker, so the
// host has nothing to fill and the batch reaches the store as the executor wrote it.
const EXITED = {
  type: "worker.exited",
  v: 1,
  actor: "host",
  task_id: TASK,
  causation_id: null,
  idem_key: `${OUTBOX}:worker.exited`,
  payload: {
    task_id: TASK,
    outbox_id: OUTBOX,
    exit_code: 0,
    signal: null,
    reason: "exited",
    duration_ms: 5,
    detail: "",
  },
};

export const COMPLETION_DRAFTS = [STARTED, EXITED];

export function worldCommand() {
  return {
    goal_id: GOAL,
    goalId: GOAL,
    kind: "start_worker",
    attempts: 1,
    outbox_id: OUTBOX,
    claim_token: "tok-r7",
    task_id: TASK,
    payload: { task_id: TASK, attempt: 1, executor: "mock" },
    spawn_intent_at: null,
    spawn_host: null,
  };
}

interface Draft {
  [key: string]: unknown;
}

/** A frozen-shape C2 double: exclusive `readEvents`, async ports, one claimable `start_worker`. */
export function createWorldStore() {
  let claimed = false;
  let seq = 0;
  const goalRow = (goalId: string) => ({
    goal_id: goalId,
    state: "working",
    kill_requested: false,
    stop_reason: null,
    needs_turn: false,
    limits_snapshot: {},
  });
  const txOf = (goalId: string) => ({
    async readGoal() {
      log({ call: "tx.readGoal", goalId });
      return goalRow(goalId);
    },
    async getCursor() {
      return 0;
    },
    async appendEvents(drafts: readonly Draft[]) {
      return drafts.map((draft) => {
        seq += 1;
        log({ call: "tx.appendEvents", goalId, type: draft["type"] });
        return { ...draft, id: EVENT_ID, goal_seq: seq };
      });
    },
    async updateGoalProjection(patch: unknown) {
      log({ call: "tx.updateGoalProjection", goalId, patch });
    },
    async upsertTaskProjection(task: unknown) {
      log({ call: "tx.upsertTaskProjection", goalId, task });
    },
    async advanceCursor(consumer: string, cursor: number) {
      log({ call: "tx.advanceCursor", goalId, consumer, cursor });
    },
    async enqueueCommand(command: unknown) {
      log({ call: "tx.enqueueCommand", goalId, command });
      return { outbox_id: OUTBOX, duplicate: false, rearmed: false };
    },
    async scheduleTimer(timer: unknown) {
      log({ call: "tx.scheduleTimer", goalId, timer });
      return { generation: 1 };
    },
    async cancelTimer(key: string) {
      log({ call: "tx.cancelTimer", goalId, key });
    },
    async markTimerFired(key: string) {
      log({ call: "tx.markTimerFired", goalId, key });
    },
    async dueTimers() {
      return [];
    },
    async listTasks() {
      return [];
    },
    async now() {
      return "2026-11-28T12:00:00.000Z";
    },
  });
  return {
    async start() {
      log({ call: "store.start" });
    },
    async dispose() {
      log({ call: "store.dispose" });
    },
    async claimCommands(input: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }) {
      log({ call: "store.claimCommands", ...input });
      if (claimed || !input.kinds.includes("start_worker")) return [];
      claimed = true;
      return [worldCommand()];
    },
    subscribe(channel: string) {
      log({ call: "store.subscribe", channel });
      return () => log({ call: "store.unsubscribe", channel });
    },
    async recordHeartbeat(holder: string) {
      log({ call: "store.recordHeartbeat", holder });
    },
    listKillPending() { return []; },
    takeOverForKill() { return undefined; },
    resumeKill() {},
    async acquireLease(goalId: string, holder: string) {
      log({ call: "store.acquireLease", goalId, holder });
      return { epoch: 1 };
    },
    async renewLease() {
      return true;
    },
    async releaseLease(goalId: string, holder: string, epoch: number) {
      log({ call: "store.releaseLease", goalId, holder, epoch });
      return true;
    },
    async assertCommandLive(outboxId: string, token: string, opts?: { lock?: boolean }) {
      log({ call: "store.assertCommandLive", outboxId, token, lock: opts?.lock === true });
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn(outboxId: string, token: string) {
      log({ call: "store.beginSpawn", outboxId, token });
      return { ok: true };
    },
    async appendCommandEvents(outboxId: string, token: string, drafts: readonly Draft[]) {
      log({ call: "store.appendCommandEvents", outboxId, token, types: drafts.map((draft) => draft["type"]) });
      return drafts.map((draft) => ({ ...draft, id: EVENT_ID, goal_seq: 1 }));
    },
    async completeCommand(outboxId: string, token: string, drafts: readonly Draft[]) {
      log({ call: "store.completeCommand", outboxId, token, drafts });
      return { ok: true };
    },
    async failCommand(outboxId: string, token: string, failure: unknown) {
      log({ call: "store.failCommand", outboxId, token, failure });
      return { ok: true, state: "dead" };
    },
    async getCommand(outboxId: string) {
      return { outbox_id: outboxId, kind: "start_worker", task_id: TASK, state: "running", spawn_intent_at: null };
    },
    withGoalTx(goalId: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown) {
      log({ call: "store.withGoalTx", goalId, epoch: lease.epoch });
      const outcome = run(txOf(goalId));
      return outcome instanceof Promise ? outcome : Promise.resolve(outcome);
    },
    withEmergencyTx(goalId: string, _lease: unknown, run: (etx: unknown) => unknown) {
      log({ call: "store.withEmergencyTx", goalId });
      const outcome = run({
        async deadLetter() {},
        async appendEvents(drafts: readonly Draft[]) {
          return drafts.map((draft) => ({ ...draft, id: EVENT_ID, goal_seq: 1 }));
        },
        async enqueueCommand() {},
        async updateGoalProjection() {},
        async advanceCursor() {},
      });
      return outcome instanceof Promise ? outcome : Promise.resolve(outcome);
    },
    async getGoal(goalId: string) {
      return goalRow(goalId);
    },
    async getTask(taskId: string) {
      return { task_id: taskId, role: "worker", state: "pending", workspace_ref: `ws/${taskId}` };
    },
    /** Strictly exclusive: only events with `goal_seq > afterSeq`. */
    async readEvents(_goalId: string, afterSeq: number, limit: number) {
      return [];
    },
    async readSnapshot(goalId: string) {
      return { goal_id: goalId, events: [], head: { last_seq: 0, last_hash: "a".repeat(64) } };
    },
    async listGoalsToAdvance() {
      return [];
    },
    async listKillPending() {
      return [];
    },
    async listIncompleteKills() {
      return [];
    },
    async resumeKill() {},
    async noteDelivery() {
      return { count: 1 };
    },
    async countRecentEvents() {
      return { count: 0 };
    },
  };
}

export function domainDouble() {
  return {
    Goal: {
      rehydrate(events: unknown[], deps: { hash(utf8: string): string }) {
        log({ call: "Goal.rehydrate", events: events.length, hash: typeof deps?.hash });
        return { folded: events.length };
      },
    },
    step(state: unknown, _event: unknown, deps: { hash(utf8: string): string }) {
      log({ call: "step", hash: typeof deps?.hash });
      return { state, effects: [] };
    },
    projection(state: unknown) {
      return {
        state: "working",
        size: null,
        outcome: null,
        stop_reason: null,
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        awaiting: null,
        needs_turn: false,
        guard_narrowed: false,
        folded: state,
        tasks: [],
      };
    },
    emergencyStop() {
      return [];
    },
    Policy: {
      check() {
        return { allow: true, flags: [] };
      },
    },
    detectRunaway() {
      return null;
    },
    allowedTools() {
      return [];
    },
  };
}

export function reasoningDouble() {
  const factory = createFactory<{ runTurn(input: unknown): Promise<unknown> }>("AgentRuntime");
  factory.register("fake", {
    validate: () => [],
    create: (config: unknown) => {
      log({ call: "runtime.create", kind: "fake", config });
      let live = true;
      const port = {
        async start() {
          log({ call: "runtime.start" });
        },
        async dispose() {
          if (!live) return;
          live = false;
          log({ call: "runtime.dispose" });
        },
        async runTurn(input: unknown) {
          log({ call: "runtime.runTurn", input });
          return {
            kind: "failed",
            failure: "llm_unavailable",
            detail: "retries_exhausted",
            invalid_args_preview: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          };
        },
      };
      // C1 `Created`: `create()` did no IO, `start()` opens, `dispose()` releases.
      return { port, dispose: () => port.dispose() };
    },
    exampleConfig: () => ({}),
  });
  factory.register("scripted", {
    validate: () => [],
    create: (config: unknown) => {
      log({ call: "runtime.create", kind: "scripted", config });
      return { port: { async runTurn() { return {}; } } };
    },
    exampleConfig: () => ({}),
  });
  return {
    AgentRuntimeFactory: factory,
    ContextBuilder: {
      build(input: unknown) {
        log({ call: "ContextBuilder.build", input });
        return { prompt_version: "p7", system: "s", user: "u" };
      },
    },
    // R23-06: the frozen C5 factories the composition root wires (C5-GV-01, C5-FAC-01).
    LLMProviderFactory: {
      create: (kind: string, config: unknown) => {
        log({ call: "provider.create", kind, config });
        return {
          provider: { async countInputTokens() { return 0; }, async stream() {} },
          start: () => { log({ call: "provider.start" }); },
          dispose: () => { log({ call: "provider.dispose" }); },
        };
      },
    },
    createStoreGoalView: (args: Record<string, unknown>) => {
      log({
        call: "goalView.create",
        singleObject: args !== null && typeof args === "object" && "events" in args && "artifacts" in args && "tenant_id" in args,
        tenant_id: args?.["tenant_id"],
      });
      return { getGoal: async () => null, readEvents: async () => [] };
    },
    createStoreTurnIndex: (args: Record<string, unknown>) => {
      log({ call: "turnIndex.create", tenant_id: args?.["tenant_id"], hasEvents: args?.["events"] !== undefined });
      return {};
    },
    createPromptStore: (config: unknown) => {
      log({ call: "promptStore.create", config });
      return {
        load: async () => {
          log({ call: "prompt.load" });
          return { prompt_version: "p7", system_template: "s", tool_descriptions: {} };
        },
      };
    },
    createFileTrustedLockReader: (config: unknown) => {
      log({ call: "trustedLock.create", config });
      return { read: async () => null };
    },
    // R25-05: scripted inherits pi's mandatory host-shared breaker registry (C5-FAC-01, C5-LLM-02d).
    createBreakerRegistry: () => {
      log({ call: "breakers.create" });
      return { forProvider: () => ({ allow: () => true, record: () => {} }) };
    },
  };
}

type ExecutorHooks = Partial<Record<ExecutorKind, CommandExecutor>>;
type ExecutorFactoryMap = Partial<Record<ExecutorKind, Factory<CommandExecutor>>>;

function executorFactory(kind: ExecutorKind, hooks: ExecutorHooks): Factory<CommandExecutor> {
  const factory = createFactory<CommandExecutor>("CommandExecutor");
  factory.register("fake", {
    validate: () => [],
    create: (config: unknown) => {
      log({ call: "executor.create", kind, implementation: "fake", config });
      let live = true;
      const port: CommandExecutor = {
        kind,
        hard_deadline_ms: 690_000,
        async execute(command: Record<string, unknown>, ctx: Record<string, unknown>) {
          const liveFacts = await (ctx["assertLive"] as () => Promise<unknown>)();
          const spawn = await (ctx["beginSpawn"] as () => Promise<unknown>)();
          await (ctx["appendProgress"] as (drafts: unknown[]) => Promise<unknown>)([{ type: "worker.output", task_id: TASK, outbox_id: OUTBOX, stream: "stdout", line: 1 }]);
          const snapshot = await (ctx["getGoalSnapshot"] as () => Promise<unknown>)();
          const task = await (ctx["getTaskContext"] as (id: string) => Promise<unknown>)(String(command["task_id"]));
          log({
            call: "executor.execute",
            kind,
            outboxId: command["outbox_id"],
            token: command["claim_token"],
            liveFacts,
            spawn,
            snapshot,
            task,
            onWake: typeof ctx["onWake"],
            scope: typeof ctx["scope"],
          });
          if (hooks[kind] !== undefined) return hooks[kind]?.execute(command, ctx);
          return { kind: "complete", drafts: COMPLETION_DRAFTS };
        },
        async recover(command: Record<string, unknown>, prior: unknown, ctx: Record<string, unknown>) {
          if (hooks[kind] !== undefined) return hooks[kind]?.recover(command, prior, ctx);
          return { kind: "complete", drafts: [] };
        },
        async cleanup(command: Record<string, unknown>, ctx: Record<string, unknown>) {
          log({ call: "executor.cleanup", kind, ctx: typeof ctx, scope: typeof (ctx as { scope?: unknown })?.scope });
          if (hooks[kind] !== undefined) return hooks[kind]?.cleanup(command, ctx);
          return { confirmed_gone: true };
        },
        async start() {
          log({ call: "executor.start", kind });
        },
        async dispose() {
          if (!live) return;
          live = false;
          log({ call: "executor.dispose", kind });
        },
      };
      return { port, dispose: () => port.dispose() };
    },
    exampleConfig: () => ({}),
  });
  // Production kind: only the composition root's selection reaches `create`; this double has no real executor.
  factory.register("real", {
    validate: () => [],
    create: (config: unknown) => {
      log({ call: "executor.create", kind, implementation: "real", config });
      const unimplemented = async (): Promise<never> => {
        throw new Error(`NotImplemented: real ${kind}`);
      };
      return {
        port: {
          kind,
          hard_deadline_ms: 690_000,
          execute: unimplemented,
          recover: unimplemented,
          cleanup: unimplemented,
          start: unimplemented,
        },
      };
    },
    exampleConfig: () => ({}),
  });
  return factory;
}

/** `src/execution` publishes the worker executors. */
export function executionFactories(hooks: ExecutorHooks = {}): ExecutorFactoryMap {
  return { start_worker: executorFactory("start_worker", hooks), stop_worker: executorFactory("stop_worker", hooks) };
}

/** `src/review` publishes the review executor. */
export function reviewFactories(hooks: ExecutorHooks = {}): ExecutorFactoryMap {
  return { run_review: executorFactory("run_review", hooks) };
}

/** An upstream that exports the factory map but returns ports without the executor surface. */
export function inertFactories(kinds: readonly ExecutorKind[]): Record<string, { create(): { port: object } }> {
  return Object.fromEntries(kinds.map((kind) => [kind, { create: () => ({ port: {} }) }]));
}
