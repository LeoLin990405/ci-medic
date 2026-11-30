// R16-05: a goal cannot be stopped and finished at once, and task.evidence is
// lawful only after worker.exited{reason:"exited"} earlier in the same batch.
import { expect, it } from "vitest";
import { evidenceDraft, exitedDraft, receivedDraft, startPayload } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];

interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<Record<string, unknown>[]>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
}

class CommandDb {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  state: "running" | "done" = "running";

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
    if (sql.includes("SET state = 'done'")) {
      this.state = "done";
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }

  private commandRow(): Record<string, unknown> {
    return {
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
      claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
      last_error: null, error_code: null, last_outcome: null, last_params_sha256: null, last_claim_token: null,
      idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: this.state === "running",
    };
  }
}

class GoalDb {
  readonly calls: Array<{ sql: string }> = [];

  async query(sql: string): Promise<{ rows: Rows }> {
    this.calls.push({ sql });
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
    if (sql.includes("FROM goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("ORDER BY goal_seq DESC")) return { rows: [{ id: CAUSE }] };
    if (sql.includes("goal_seq = $2")) return { rows: [{ ok: 1 }] };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
  };
}

function stopped(cause: string): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "stop:kill_switch",
    payload: { reason: "kill_switch", summary: "stop", side_effects: [] },
  };
}

function finished(cause: string): Record<string, unknown> {
  return {
    type: "goal.finished", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "fin:fixed",
    payload: { outcome: "fixed", summary: "done", evidence: [] },
  };
}

function evidence(outbox: string, cause: string): Record<string, unknown> {
  return evidenceDraft({ task: TASK, outbox, cause }, {
    task_id: TASK, diff_artifact: null, files: [], scope_ok: true, out_of_scope: [],
    result_commit: null, argv_artifact: null,
    worker_report: { subtype: "ok", num_turns: 1, cost_usd: 0.41 },
  });
}

async function openFake(): Promise<Store> {
  const loaded = await importAllOrFail<{ EventStoreFactory: { create(kind: string, config: unknown): Store } }>(
    "src/infra/store/index.ts",
    ["EventStoreFactory"],
  );
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => Date.parse("2026-11-29T00:00:00.000Z") },
    max_running_start_worker: 4,
  });
  await store.start();
  return store;
}

async function leased(ref: string): Promise<{ store: Store; goalId: string; lease: { holder: string; epoch: number }; cause: string }> {
  const store = await openFake();
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: ref }) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, cause };
}

async function claimed(ref: string): Promise<{ store: Store; goalId: string; outbox: string; token: string; cause: string }> {
  const { store, goalId, lease, cause } = await leased(ref);
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(TASK), idem_key: `start_worker:${TASK}`,
  }));
  const [row] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (row === undefined) throw new Error("claim missing");
  return { store, goalId, outbox: String(row["outbox_id"]), token: String(row["claim_token"]), cause };
}

async function bind<T extends GoalDb | CommandDb>(db: T, dir: string): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: T, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  return store;
}

it("R16-05 fake rejects a stopped goal that also carries an outcome, and a finished goal that also carries a stop reason", async () => {
  const stoppedCase = await leased("r16-stop-outcome");
  const beforeStop = await stoppedCase.store.getGoal(stoppedCase.goalId);
  await expect(stoppedCase.store.withGoalTx(stoppedCase.goalId, stoppedCase.lease, async (tx) => {
    await tx.appendEvents([stopped(stoppedCase.cause)]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch", outcome: "fixed", needs_turn: false });
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect((await stoppedCase.store.getGoal(stoppedCase.goalId))?.["state"]).toBe(beforeStop?.["state"]);
  expect((await stoppedCase.store.readEvents(stoppedCase.goalId, 0, 20)).map((event) => event["type"])).toEqual(["goal.received"]);

  const finishedCase = await leased("r16-finished-reason");
  await expect(finishedCase.store.withGoalTx(finishedCase.goalId, finishedCase.lease, async (tx) => {
    await tx.appendEvents([finished(finishedCase.cause)]);
    await tx.updateGoalProjection({ state: "finished", outcome: "fixed", stop_reason: "kill_switch", needs_turn: false });
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect((await finishedCase.store.getGoal(finishedCase.goalId))?.["state"]).toBe("classify");
  expect((await finishedCase.store.readEvents(finishedCase.goalId, 0, 20)).some((event) => event["type"] === "goal.finished")).toBe(false);
});

it("R16-05 postgres rejects the same conflicting terminal projections and rolls the transaction back", async () => {
  const stoppedDb = new GoalDb();
  const stoppedStore = await bind(stoppedDb, tmp("r16-05-pg-stop"));
  await expect(stoppedStore.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.appendEvents([stopped(CAUSE)]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch", outcome: "fixed", needs_turn: false });
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(stoppedDb.calls.some((call) => call.sql === "COMMIT")).toBe(false);

  const finishedDb = new GoalDb();
  const finishedStore = await bind(finishedDb, tmp("r16-05-pg-fin"));
  await expect(finishedStore.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.appendEvents([finished(CAUSE)]);
    await tx.updateGoalProjection({ state: "finished", outcome: "fixed", stop_reason: "kill_switch", needs_turn: false });
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(finishedDb.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R16-05 fake accepts evidence only after an exited worker in the same batch", async () => {
  const early = await claimed("r16-evidence-early");
  const bound = { task: TASK, outbox: early.outbox, cause: early.cause };
  await expect(early.store.completeCommand(early.outbox, early.token, [
    evidence(early.outbox, early.cause),
    exitedDraft(bound, "exited"),
  ])).rejects.toMatchObject({ name: "InvalidEvent" });
  expect((await early.store.readEvents(early.goalId, 0, 20)).some((event) => event["type"] === "task.evidence")).toBe(false);
  expect((await early.store.getCommand(early.outbox))?.["state"]).toBe("running");

  const late = await claimed("r16-evidence-late");
  const lateBound = { task: TASK, outbox: late.outbox, cause: late.cause };
  await expect(late.store.completeCommand(late.outbox, late.token, [
    exitedDraft(lateBound, "exited"),
    evidence(late.outbox, late.cause),
  ])).resolves.toMatchObject({ ok: true });
});

it("R16-05 postgres accepts evidence only after an exited worker in the same batch", async () => {
  const early = new CommandDb();
  const earlyStore = await bind(early, tmp("r16-05-pg-early"));
  const bound = { task: TASK, outbox: OUTBOX, cause: CAUSE };
  await expect(earlyStore.completeCommand(OUTBOX, TOKEN, [evidence(OUTBOX, CAUSE), exitedDraft(bound, "exited")])).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(early.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(early.calls.some((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "task.evidence")).toBe(false);

  const late = new CommandDb();
  const lateStore = await bind(late, tmp("r16-05-pg-late"));
  await expect(lateStore.completeCommand(OUTBOX, TOKEN, [exitedDraft(bound, "exited"), evidence(OUTBOX, CAUSE)])).resolves.toMatchObject({ ok: true });
});
