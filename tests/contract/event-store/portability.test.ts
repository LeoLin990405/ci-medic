import { expect, inject, it } from "vitest";
import { EventStoreFactory } from "../../../src/infra/store/index.js";
import type { EventStore, GoalTx, Lease } from "../../../src/orchestration/ports/event-store.js";
import { draft, finishedDraft, newTask, outputDraft, receivedDraft, startPayload, stoppedDraft, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { DB_CASE_MS, useC2 } from "../../helpers/c2/store.js";
import { killArgs } from "../../helpers/c2/workflow.js";
import { indepEventHash } from "../../helpers/jcs.js";

declare module "vitest" {
  export interface ProvidedContext {
    eventStoreKind: "postgres" | "fake";
  }
}

const kind = inject("eventStoreKind");
const fixture = useC2();

interface Goal {
  store: EventStore;
  id: string;
  root: string;
  lease: Lease;
}

async function openStore(): Promise<EventStore> {
  if (kind === "postgres") return (await fixture.setup()).store as EventStore;
  const store = EventStoreFactory.create("fake", { data_dir: fixture.tmp("portable"), host_id: "host-a" });
  fixture.track(store);
  await store.start();
  return store;
}

function check(name: string, exercise: (goal: Goal) => Promise<void>): void {
  it(`[${kind}] @portable ${name}`, async () => {
    const store = await openStore();
    const received = await store.createGoal({ draft: receivedDraft() }, { max_active: 4 });
    const id = String(received.goal.id);
    const root = String(received.events[0]?.id);
    const holder = "host-a";
    const lease = await store.acquireLease(id, holder, 60_000);
    if (lease === null) throw new Error("could not acquire the fixture Goal lease");
    await exercise({ store, id, root, lease: { holder, epoch: lease.epoch } });
  }, DB_CASE_MS);
}

const tx = <T>(g: Goal, run: (transaction: GoalTx) => T | Promise<T>) => g.store.withGoalTx(g.id, g.lease, run);
const append = (g: Goal, writes: readonly Record<string, unknown>[]) => tx(g, (t) => t.appendEvents(writes));
const advance = (g: Goal, seq: number) => tx(g, (t) => t.advanceCursor("audit", seq));
const cursor = (g: Goal) => tx(g, (t) => t.getCursor("audit"));
const read = (g: Goal) => g.store.readEvents(g.id, 0, 100);
const turn = (g: Goal) => draft("agent.turn.started", { cause: g.root });
const due = (g: Goal) => tx(g, (t) => t.dueTimers());
const schedule = (g: Goal, delay = 0) => tx(g, (t) => t.scheduleTimer({ key: "wallclock", due_in_ms: delay, purpose: "goal_wallclock", ref: g.id }));
const reject = (name: string) => expect.objectContaining({ name });

async function enqueue(g: Goal): Promise<{ task: string; outbox: string; cause: string }> {
  const task = newTask();
  const { outbox_id } = await tx(g, async (t) => {
    await t.appendEvents([taskCreatedDraft(task, g.root)]);
    await t.upsertTaskProjection({
      id: task, goal_id: g.id, role: "worker", step_id: null, plan_version: 0,
      executor: "mock", objective: "fix the test", scope_globs: ["src/**"], state: "pending",
      attempt: 1, retry_of: null, result: null, failure: null,
    });
    return t.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` });
  });
  return { task, outbox: outbox_id, cause: g.root };
}

const claims = (g: Goal) => g.store.claimCommands({ holder: "host-a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });

async function claim(g: Goal): Promise<string> {
  const [row] = await claims(g);
  if (row === undefined) throw new Error("the fixture command was not claimed");
  return row.claim_token;
}

async function finish(g: Goal): Promise<void> {
  await tx(g, async (t) => {
    await t.appendEvents([finishedDraft(g.root)]);
    await t.updateGoalProjection({ state: "finished", outcome: "fixed", needs_turn: false });
  });
}

async function kill(g: Goal) {
  const args = killArgs(g.id);
  const result = await g.store.requestKill(g.id, args.actor, args.killId, args.options);
  expect(result.goal_ids).toEqual([g.id]);
  return args;
}

check("creates an observable sequence-1 root", async (g) => {
  expect(await read(g)).toMatchObject([{ id: g.root, type: "goal.received", goal_seq: 1 }]);
});

check("allocates consecutive sequences for a batch", async (g) => {
  expect((await append(g, [turn(g), turn(g)])).map((event) => event.goal_seq)).toEqual([2, 3]);
  expect(await g.store.getGoal(g.id)).toMatchObject({ last_seq: 3 });
});

check("does not consume a sequence when its transaction rolls back", async (g) => {
  const error = new Error("caller abort");
  await expect(tx(g, async (t) => {
    await t.appendEvents([turn(g)]);
    throw error;
  })).rejects.toBe(error);
  expect(await append(g, [turn(g)])).toMatchObject([{ goal_seq: 2 }]);
});

check("paginates from an exclusive sequence with the requested limit", async (g) => {
  await append(g, [turn(g), turn(g), turn(g)]);
  expect(await g.store.readEvents(g.id, 2, 1)).toMatchObject([{ goal_seq: 3 }]);
  expect(await g.store.readEvents(g.id, 4, 1)).toEqual([]);
});

check("exposes a snapshot head matching its independently recomputed event hash", async (g) => {
  await append(g, [turn(g)]);
  const snapshot = await g.store.readSnapshot(g.id);
  if (!snapshot?.events[1]) throw new Error("missing second committed event");
  expect(snapshot.head).toEqual({ last_seq: 2, last_hash: indepEventHash(snapshot.events[1]) });
  expect(snapshot.events[1].prev_hash).toBe(snapshot.events[0]?.hash);
});

check("marks an identical append as a duplicate within the transaction", async (g) => {
  const item = turn(g);
  expect(await append(g, [item, item])).toMatchObject([{ duplicate: false, goal_seq: 2 }, { duplicate: true, goal_seq: 2 }]);
  expect(await read(g)).toHaveLength(2);
});

check("preserves the event identity on a later idempotent append", async (g) => {
  const item = turn(g);
  const [first] = await append(g, [item]);
  expect(await append(g, [item])).toMatchObject([{ id: first?.id, duplicate: true }]);
});

check("rejects a conflicting idempotency key and rolls back its batch", async (g) => {
  const item = turn(g);
  const [prior] = await append(g, [item]);
  await expect(append(g, [turn(g), { ...item, causation_id: prior?.id }])).rejects.toEqual(reject("IdempotencyConflict"));
  expect(await read(g)).toHaveLength(2);
});

check("returns sequence zero for a new cursor", async (g) => {
  expect(await cursor(g)).toBe(0);
});

check("persists a cursor advancement independently by consumer", async (g) => {
  await advance(g, 1);
  expect(await cursor(g)).toBe(1);
  expect(await tx(g, (t) => t.getCursor("reporter"))).toBe(0);
});

check("rejects cursor regression without altering its position", async (g) => {
  await advance(g, 1);
  await expect(advance(g, 0)).rejects.toEqual(reject("CursorRegression"));
  expect(await cursor(g)).toBe(1);
});

check("rejects a cursor position beyond the event head", async (g) => {
  await expect(advance(g, 2)).rejects.toEqual(reject("CursorRegression"));
  expect(await cursor(g)).toBe(0);
});

check("lists an immediate timer once until it is fired", async (g) => {
  const { generation } = await schedule(g);
  expect(await due(g)).toMatchObject([{ key: "wallclock", generation }]);
  await tx(g, (t) => t.markTimerFired("wallclock", generation));
  expect(await due(g)).toEqual([]);
});

check("does not make a future timer due by scheduling it twice", async (g) => {
  const original = await schedule(g, 60_000);
  expect(await schedule(g)).toEqual(original);
  expect(await due(g)).toEqual([]);
});

check("cancels an armed timer", async (g) => {
  await schedule(g);
  await tx(g, (t) => t.cancelTimer("wallclock"));
  expect(await due(g)).toEqual([]);
});

check("does not let a prior generation fire a rearmed timer", async (g) => {
  const first = await schedule(g);
  await tx(g, (t) => t.markTimerFired("wallclock", first.generation));
  const second = await schedule(g);
  expect(second.generation).toBe(first.generation + 1);
  await tx(g, (t) => t.markTimerFired("wallclock", first.generation));
  expect(await due(g)).toMatchObject([{ generation: second.generation }]);
});

check("fences command output with the current claim", async (g) => {
  const command = await enqueue(g);
  const token = await claim(g);
  expect(await g.store.appendCommandEvents(command.outbox, token, [outputDraft(command)])).toMatchObject([{ type: "worker.output", task_id: command.task }]);
  expect(await claims(g)).toEqual([]);
});

check("rejects a wrong claim token before persisting output", async (g) => {
  const command = await enqueue(g);
  await claim(g);
  const before = await read(g);
  await expect(g.store.appendCommandEvents(command.outbox, "a".repeat(32), [outputDraft(command)])).rejects.toEqual(reject("StaleClaim"));
  expect(await read(g)).toEqual(before);
});

check("reattaches the same ownership on repeated begin-spawn", async (g) => {
  const command = await enqueue(g);
  const token = await claim(g);
  expect(await g.store.beginSpawn(command.outbox, token)).toMatchObject({ ok: true });
  expect(await g.store.beginSpawn(command.outbox, token)).toEqual({ ok: true, already: true });
});

check("denies a scheduler entry through a command claim", async (g) => {
  const command = await enqueue(g);
  const token = await claim(g);
  const before = await read(g);
  await expect(g.store.appendCommandEvents(command.outbox, token, [turn(g)])).rejects.toEqual(reject("EntryNotAllowed"));
  expect(await read(g)).toEqual(before);
});

check("denies an executor entry through a scheduler transaction", async (g) => {
  const command = await enqueue(g);
  const before = await read(g);
  await expect(append(g, [outputDraft(command)])).rejects.toEqual(reject("EntryNotAllowed"));
  expect(await read(g)).toEqual(before);
});

check("commits a terminal event and the matching projection together", async (g) => {
  await finish(g);
  expect(await g.store.getGoal(g.id)).toMatchObject({ state: "finished", outcome: "fixed" });
  expect((await read(g)).at(-1)).toMatchObject({ type: "goal.finished" });
});

check("rolls back a terminal event without its projection", async (g) => {
  await expect(append(g, [stoppedDraft(g.root)])).rejects.toEqual(reject("ProjectionMismatch"));
  expect(await read(g)).toMatchObject([{ type: "goal.received" }]);
});

check("rejects changing the terminal state of a committed goal", async (g) => {
  await finish(g);
  await expect(tx(g, (t) => t.updateGoalProjection({ state: "stopped", stop_reason: "internal_error" }))).rejects.toEqual(reject("GoalTerminal"));
  expect(await g.store.getGoal(g.id)).toMatchObject({ state: "finished", outcome: "fixed" });
});

check("registers a goal-scoped stop visibly and exactly once", async (g) => {
  const args = await kill(g);
  await g.store.requestKill(g.id, args.actor, args.killId, args.options);
  expect(await g.store.getGoal(g.id)).toMatchObject({ kill_requested: true });
  expect(await g.store.listKillPending()).toEqual([g.id]);
  expect((await read(g)).filter((event) => event.type === "operator.kill")).toHaveLength(1);
});

check("refuses an already claimed worker start after a stop registers", async (g) => {
  const command = await enqueue(g);
  const token = await claim(g);
  await kill(g);
  expect(await g.store.beginSpawn(command.outbox, token)).toEqual({ ok: false, reason: "kill_requested" });
});
