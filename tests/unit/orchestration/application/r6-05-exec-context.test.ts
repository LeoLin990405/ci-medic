// R6-05 / R7-07: the context a claimed command runs in. C4 hands C6 the frozen C2 fences
// (`assertCommandLive`, `beginSpawn`, `appendCommandEvents`) without guessing at the store's
// parameter list, a subscribable wake, the whole Goal and Task rows, one full context for
// `execute`, `recover` and `cleanup`, the awaited and paged trace of the command's own events, and
// a cleanup that is asked again while it could not confirm. Every case runs the real host against
// the strict frozen-port double (r7-store.ts); nothing here reads source text.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, OUTBOX_B, TASK, TASK_B } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

const HOLDER = "host-r7-07";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  await flushTicks(6);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const RECEIVED: R7Event = {
  goal_seq: 1,
  type: "goal.received",
  id: r7EventId(1),
  causation_id: null,
  payload: {
    source: "api",
    external_ref: "fix-1",
    trigger: "manual",
    objective: "fix the off-by-one",
    target: { origin: "fixture", url: "https://example.invalid/repo.git", ref: "main" },
    acceptance: { argv: "npm test", argv_sha256: "a".repeat(64) },
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: { small: true },
    evidence: [],
    request_hash: "b".repeat(64),
    mock_output: { mode: "fixed" },
  },
};

const TASK_ROW = {
  task_id: TASK,
  role: "worker",
  state: "running",
  workspace_ref: `ws/${TASK}`,
  objective: "fix the off-by-one",
  scope_globs: ["src/**"],
};

/** What C2 `assertCommandLive` answers unless a case says otherwise. */
const LIVE = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

/** The Goal row as C2 `getGoal` answers it here: the projected fields, then `goal.received`'s snapshot. */
const GOAL_SNAPSHOT = {
  goal_id: GOAL,
  state: "working",
  kill_requested: false,
  stop_reason: null,
  needs_turn: false,
  ...RECEIVED.payload,
};

/** The members of the ExecContext contract (dispatcher.md, `ExecContext = {…}`) that C4 binds. */
const CONTEXT_MEMBERS = [
  "appendProgress",
  "artifacts",
  "assertLive",
  "beginSpawn",
  "getGoalSnapshot",
  "getTaskContext",
  "hit",
  "holder",
  "host_id",
  "logger",
  "nowMs",
  "onWake",
  "pause",
  "scope",
  "signal",
  "telemetry",
];

interface Context {
  host_id: string;
  holder: string;
  signal: { aborted: boolean };
  scope: unknown;
  nowMs(): number;
  assertLive(opts?: { lock?: boolean }): Promise<unknown>;
  beginSpawn(): Promise<unknown>;
  appendProgress(drafts: readonly unknown[]): unknown;
  onWake(cb: () => void): () => void;
  getGoalSnapshot(): Promise<unknown>;
  getTaskContext(taskId: string): Promise<unknown>;
  pause(point: string): Promise<void>;
}

const claim = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  goal_id: GOAL,
  goalId: GOAL,
  kind: "start_worker",
  outbox_id: OUTBOX,
  claim_token: "tok-1",
  attempts: 1,
  task_id: TASK,
  ...extra,
});

async function start(store: R7Store, port: Record<string, unknown>, timeScale?: number) {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry(port as never),
    faults: { hit() {}, async pause() {} },
    holder: HOLDER,
    maxWorkers: 2,
    storeKind: "fake",
    storeConfig: {},
    ...(timeScale !== undefined ? { timeScale } : {}),
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) throw new Error(wired.detail);
  await wired.started;
  return wired;
}

it("assertLive calls the frozen assertCommandLive(outbox_id, claim_token, opts) however the store declared it, and answers what the store answered", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[claim()]], live: { kill_requested: true } });
  const answers: unknown[] = [];
  const wired = await start(store, {
    async execute(_cmd: unknown, ctx: Context) {
      answers.push(await ctx.assertLive(), await ctx.assertLive({ lock: true }));
      return { kind: "complete", drafts: [] };
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(40);
    expect(store.calls.complete).toHaveLength(1);
    // The store's method has default parameters (its `length` is 0): it is still the fence, called
    // with the frozen three arguments and the receiver.
    expect(store.calls.live).toEqual([
      { outboxId: OUTBOX, token: "tok-1", opts: null },
      { outboxId: OUTBOX, token: "tok-1", opts: { lock: true } },
    ]);
    expect(answers).toEqual([{ ...LIVE, kill_requested: true }, { ...LIVE, kill_requested: true }]);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("beginSpawn and appendProgress call the frozen beginSpawn(outbox_id, token) and appendCommandEvents(outbox_id, token, drafts) the same way", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[claim()]] });
  const results: unknown[] = [];
  const wired = await start(store, {
    async execute(_cmd: unknown, ctx: Context) {
      // The frozen port is asynchronous: the executor awaits the rows the store persisted.
      results.push(await ctx.beginSpawn(), await ctx.appendProgress([{ type: "worker.output", text: "x" }]));
      return { kind: "complete", drafts: [] };
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(40);
    expect(store.calls.complete).toHaveLength(1);
    expect(store.calls.spawns).toEqual([{ outboxId: OUTBOX, token: "tok-1" }]);
    expect(store.calls.appends).toEqual([
      { outboxId: OUTBOX, token: "tok-1", drafts: [{ type: "worker.output", text: "x" }] },
    ]);
    expect(results[0]).toEqual({ ok: true });
    expect(results[1]).toEqual([{ type: "worker.output", text: "x" }]);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("onWake subscribes the claim: its callbacks run on every executor wake, the doorbell and the 250 ms tick, until they unsubscribe", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[claim()]] });
  const wakes: string[] = [];
  let release: (value: unknown) => void = () => undefined;
  const held = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  const wired = await start(store, {
    async execute(_cmd: unknown, ctx: Context) {
      const first = ctx.onWake(() => wakes.push("first"));
      ctx.onWake(() => {
        throw new Error("one claim's failing self-check must not skip the others");
      });
      ctx.onWake(() => wakes.push("third"));
      // `onWake` returns the unsubscribe for exactly its own callback.
      expect(typeof first).toBe("function");
      first();
      return held;
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(40);
    expect(wakes.length).toBeGreaterThan(0);
    expect([...new Set(wakes)]).toEqual(["third"]);
    const before = wakes.length;
    wired.host.doorbell();
    await flushTicks(4);
    expect(wakes.slice(before)).toEqual(["third"]);
    // The periodic executor wake: due on the first tick, then every 250 ms of host time.
    await wired.host.tick(60_000);
    expect(wakes.slice(before)).toEqual(["third", "third"]);
    await wired.host.tick(60_100);
    expect(wakes.slice(before)).toEqual(["third", "third"]);
    await wired.host.tick(60_250);
    expect(wakes.slice(before)).toEqual(["third", "third", "third"]);
    // The claim ends: its subscriptions end with it.
    release({ kind: "complete", drafts: [] });
    await flushTicks(40);
    const settled = wakes.length;
    wired.host.doorbell();
    await wired.host.tick(61_000);
    expect(wakes).toHaveLength(settled);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("getGoalSnapshot answers the whole Goal with the goal.received snapshot and getTaskContext the whole Task row", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[claim()]], tasks: [TASK_ROW] });
  const seen: Record<string, unknown> = {};
  const wired = await start(store, {
    async execute(cmd: { task_id?: string }, ctx: Context) {
      seen.goal = await ctx.getGoalSnapshot();
      seen.task = await ctx.getTaskContext(String(cmd.task_id));
      seen.missing = await ctx.getTaskContext(TASK_B);
      return { kind: "complete", drafts: [] };
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(40);
    expect(seen.goal).toEqual(GOAL_SNAPSHOT);
    expect(seen.task).toMatchObject({
      ...TASK_ROW,
      task_created: null,
      outbox_id: null,
      command_status: null,
      spawn_intent_at: null,
      spawn_host: null,
      worker_started: false,
      worker_exited: false,
      start_command: null,
    });
    expect(seen.missing).toBeNull();
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("execute and cleanup receive one full context, the same object, for the claim", async () => {
  const store = r7Store({ events: [RECEIVED], claims: [[claim()]], tasks: [TASK_ROW] });
  const contexts: Record<string, Context | undefined> = {};
  const wired = await start(store, {
    async execute(_cmd: unknown, ctx: Context) {
      contexts.execute = ctx;
      return { kind: "complete", drafts: [] };
    },
    async cleanup(_cmd: unknown, ctx: Context) {
      contexts.cleanup = ctx;
      return { confirmed_gone: true };
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(40);
    expect(store.calls.complete).toHaveLength(1);
    const ctx = contexts.execute;
    expect(Object.keys(ctx ?? {}).sort()).toEqual(CONTEXT_MEMBERS);
    expect(contexts.cleanup).toBe(ctx);
    expect(ctx?.host_id).toBe(HOLDER);
    expect(ctx?.holder).toBe(HOLDER);
    expect(ctx?.signal.aborted).toBe(false);
    expect(ctx?.scope).toBeDefined();
    expect(typeof ctx?.nowMs()).toBe("number");
    expect(await ctx?.getGoalSnapshot()).toEqual(GOAL_SNAPSHOT);
    expect(await ctx?.getTaskContext(TASK)).toMatchObject({
      ...TASK_ROW,
      task_created: null,
      outbox_id: null,
      command_status: null,
      spawn_intent_at: null,
      spawn_host: null,
      worker_started: false,
      worker_exited: false,
      start_command: null,
      has_worker_started: false,
      has_worker_exited: false,
      has_review_started: false,
      has_review_result: false,
    });
    expect(await ctx?.assertLive({ lock: true })).toEqual(LIVE);
    expect(store.calls.live).toEqual([{ outboxId: OUTBOX, token: "tok-1", opts: { lock: true } }]);
    await ctx?.pause("disp.after_claim");
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("recover receives the awaited, paged trace of its own command — by outbox_id and by task_id — with the claim's spawn facts and the full context", async () => {
  // 1 205 events: three pages for a reader that asks for at most 500 at a time.
  const outputs = (firstSeq: number, count: number): R7Event[] =>
    Array.from({ length: count }, (_, index): R7Event => {
      const mine = index % 2 === 0;
      return {
        goal_seq: firstSeq + index,
        type: "worker.output",
        id: r7EventId(firstSeq + index),
        causation_id: null,
        payload: { task_id: mine ? TASK : TASK_B, stream: "stdout", text: `line ${index}`, line: index + 1 },
      };
    });
  const started: R7Event = {
    goal_seq: 2,
    type: "worker.started",
    id: r7EventId(2),
    causation_id: r7EventId(1),
    payload: { task_id: TASK, outbox_id: OUTBOX, handle: "h-1", pid: 4242 },
  };
  const foreignProgress: R7Event = {
    goal_seq: 3,
    type: "worker.progress",
    id: r7EventId(3),
    causation_id: r7EventId(2),
    payload: { outbox_id: OUTBOX_B, sample_seq: 1, tree_hash: "c".repeat(64) },
  };
  const mine = outputs(4, 1200);
  const events = [RECEIVED, started, foreignProgress, ...mine];
  const store = r7Store({
    events,
    claims: [[claim({ attempts: 2, spawn_intent_at: "2026-11-28T12:00:00.000Z", spawn_host: "host-old" })]],
  });
  const contexts: Record<string, Context | undefined> = {};
  const traces: unknown[] = [];
  const wired = await start(store, {
    async recover(cmd: { spawn_intent_at?: string; spawn_host?: string }, prior: unknown, ctx: Context) {
      traces.push({ cmd, prior });
      contexts.recover = ctx;
      return { kind: "complete", drafts: [] };
    },
    async cleanup(_cmd: unknown, ctx: Context) {
      contexts.cleanup = ctx;
      return { confirmed_gone: true };
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(60);
    expect(store.calls.complete).toHaveLength(1);
    // The whole stream was awaited in pages of at most 500, from the start.
    expect(store.calls.readEvents.map((call) => [call.afterSeq, call.limit])).toEqual([[0, 500], [500, 500], [1000, 500]]);
    expect(traces).toHaveLength(1);
    const { prior } = traces[0] as { prior: Record<string, unknown> };
    expect(prior.spawn_intent_at).toBe("2026-11-28T12:00:00.000Z");
    expect(prior.spawn_host).toBe("host-old");
    // Process discovery is the executor's own (C4-DSP-05): the host lists what it can know.
    expect(prior.discovered).toEqual([]);
    // Only this command's events: its worker.started by outbox_id and its Task's output by task_id.
    // The other Task's 600 lines and the other command's worker.progress are not in the trace.
    expect(prior.events_for_outbox).toEqual([started, ...mine.filter((row) => (row.payload as { task_id: string }).task_id === TASK)]);
    const trace = prior.events_for_outbox as R7Event[];
    expect(trace).toHaveLength(601);
    expect(Object.keys(contexts.recover ?? {}).sort()).toEqual(CONTEXT_MEMBERS);
    expect(contexts.cleanup).toBe(contexts.recover);
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("recover never decides on a stream it could not read: the command goes back with back-off, neither killed nor handed to the executor", async () => {
  const store = r7Store({
    events: [RECEIVED],
    claims: [[claim({ attempts: 2 })]],
    readEventsError: { code: "StoreUnavailable" },
  });
  const recoveries: unknown[] = [];
  const wired = await start(store, {
    async recover(cmd: unknown) {
      recoveries.push(cmd);
      return { kind: "complete", drafts: [] };
    },
    async cleanup() {
      return { confirmed_gone: true };
    },
  });
  try {
    wired.host.doorbell();
    await flushTicks(40);
    expect(store.calls.readEvents.length).toBeGreaterThan(0);
    expect(recoveries).toEqual([]);
    // Nothing was decided and nothing was started: the second attempt's normal back-off —
    // min(30 s, 1 s × 2^(attempts−1)) × U(0.5, 1.5), so 2 s × U(0.5, 1.5) here — and nothing
    // says the command is dead.
    expect(store.calls.complete).toEqual([]);
    expect(store.calls.fail).toHaveLength(1);
    const failure = store.calls.fail[0]?.failure as { retry_in_ms?: number; error?: string } | undefined;
    expect(store.calls.fail[0]?.outboxId).toBe(OUTBOX);
    expect(failure?.retry_in_ms).toBeGreaterThanOrEqual(1_000);
    expect(failure?.retry_in_ms).toBeLessThan(3_000);
    expect(failure?.error).toContain("StoreUnavailable");
  } finally {
    expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
  }
});

it("a cleanup that could not confirm is asked again on the next check of the same claim, with its context, until it confirms", async () => {
  // The host's hard-deadline timer is a setTimeout: the test drives it.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const store = r7Store({ events: [RECEIVED], claims: [[claim()]] });
    const cleanups: Array<{ ctx: Context | undefined; answer: boolean }> = [];
    const answers = [false, true];
    const contexts: Record<string, Context | undefined> = {};
    // start_worker's hard deadline is 690 s; the scale makes it 690 ms of driven time.
    const wired = await start(store, {
      execute(_cmd: unknown, ctx: Context) {
        contexts.execute = ctx;
        // An executor that neither returns nor heeds the abort: the host's deadline path settles it.
        return new Promise(() => undefined);
      },
      async cleanup(_cmd: unknown, ctx: Context) {
        const answer = answers.shift() ?? true;
        cleanups.push({ ctx, answer });
        return { confirmed_gone: answer };
      },
    }, 0.001);
    try {
      wired.host.doorbell();
      await flushTicks(40);
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(690);
      await flushTicks(4);
      // First check: the executor cannot confirm yet, and nothing is settled on an unconfirmed cleanup.
      await wired.host.tick(60_000);
      await flushTicks(20);
      expect(cleanups.map((row) => row.answer)).toEqual([false]);
      expect(store.calls.complete).toEqual([]);
      // Second check of the same claim: the cleanup is probed again, not answered from the first try.
      await wired.host.tick(60_100);
      await flushTicks(20);
      expect(cleanups.map((row) => row.answer)).toEqual([false, true]);
      // The deadline settles the command with the kind's event, through completeCommand.
      expect(store.calls.complete).toMatchObject([{
        outboxId: OUTBOX,
        token: "tok-1",
        drafts: [{
          type: "worker.exited",
          payload: { reason: "timeout", detail: "executor hard deadline" },
        }],
      }]);
      expect(store.calls.fail).toEqual([]);
      for (const row of cleanups) {
        expect(Object.keys(row.ctx ?? {}).sort()).toEqual(CONTEXT_MEMBERS);
        expect(row.ctx).toBe(contexts.execute);
      }
    } finally {
      expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
    }
  } finally {
    vi.useRealTimers();
  }
});
