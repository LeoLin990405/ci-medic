// R10-06 (readapted by R11-07): withEmergencyTx exists to stop a Goal. Its
// projection write may set ONLY state, stop_reason and the source. needs_turn
// is derived (C2-GUARD-01); budget and result fields (spent, size, outcome)
// belong to the normal path. A legal L3 stop batch carrying any of them rolls
// back whole. On a Goal that is already stopped, a projection write with no
// event and no command is not a stop and not a dead-letter replay, so it
// rolls back too.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const TASK = "t_01JD00000000000000000000T1";
const HASH = "ab".repeat(32);
const GOAL = "g_01JD00000000000000000000C2";
const CAUSE = "e_01JD00000000000000000000E1";
const tmp = useTmpDirs();

type Field = "spent" | "size" | "outcome" | "needs_turn";

const SMUGGLED: Record<Field, Record<string, unknown>> = {
  spent: { spent: { tokens: 7, agent_turns: 0, worker_runs: 1, wall_clock_s: 0 } },
  size: { size: "large" },
  outcome: { outcome: "fixed" },
  needs_turn: { needs_turn: false },
};
const FIELDS = Object.keys(SMUGGLED) as Field[];
const STOP_PATCH = { state: "stopped", stop_reason: "internal_error", projection_source: "emergency" };
const ZERO_SPENT = { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };

interface Lease {
  holder: string;
  epoch: number;
}

interface Emergency {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  deadLetter(consumer: string, seq: number, detector: string): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
}

interface Store {
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<unknown>): Promise<unknown>;
  withEmergencyTx(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<unknown>): Promise<unknown>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  findCommandByIdemKey(idemKey: string): Promise<Record<string, unknown> | null>;
}

function limits(): Record<string, number> {
  const keys = [
    "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps",
    "max_rejections_per_phase", "max_turn_failures_per_phase", "max_retry_per_step",
    "max_replan", "max_aborts_per_phase", "turn_token_reserve", "guard_repeat_tool_n",
    "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
    "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max",
    "guard_output_bytes_max",
  ];
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = key === "guard_output_bytes_max" ? 1024 : 1;
  return out;
}

function goalDraft(ref: string): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: {
      source: "api", external_ref: ref, trigger: "manual", objective: "fix the fixture",
      target: {
        kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
        base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: HASH },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
      limits_snapshot: limits(),
      worker_kind: "mock", sandbox_kind: "worktree",
      flags_snapshot: {
        "worker.real": false, "sandbox.container": false, "review.llm": false,
        "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
      },
      evidence: [], mock_output: null, request_hash: HASH,
    },
  };
}

function startPayload(): Record<string, unknown> {
  return {
    task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
    base: { kind: "fixture", commit: "a".repeat(40) }, objective: "do the task", scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

function guard(cause: string): Record<string, unknown> {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "guard:stop",
    payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
  };
}

function stopped(cause: string): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "stop:internal_error",
    payload: { reason: "internal_error", summary: "stop", side_effects: [] },
  };
}

function stopCommand(): { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string } {
  return {
    kind: "stop_worker", task_id: TASK,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    idem_key: `stop_worker:${TASK}`,
  };
}

/** A complete L3 stop. `projection` is merged over the stop patch. */
async function stopBundle(tx: Emergency, cause: string, projection: Record<string, unknown> = {}): Promise<void> {
  await tx.deadLetter("scheduler", 1, "delivery_count");
  await tx.appendEvents([guard(cause), stopped(cause)]);
  await tx.updateGoalProjection({ ...STOP_PATCH, ...projection });
  await tx.enqueueCommand(stopCommand());
  await tx.advanceCursor("scheduler", 1);
}

function untouched(view: Record<string, unknown> | null): unknown {
  return {
    state: view?.["state"],
    stop_reason: view?.["stop_reason"],
    outcome: view?.["outcome"],
    size: view?.["size"],
    projection_source: view?.["projection_source"],
    spent: view?.["spent"],
  };
}

const LIVE = { state: "classify", stop_reason: null, outcome: null, size: null, projection_source: "normal", spent: ZERO_SPENT };

// ---------- fake ----------

async function leasedFake(ref: string): Promise<{ store: Store; goalId: string; lease: Lease; cause: string }> {
  const loaded = await importAllOrFail<{ EventStoreFactory: { create(kind: string, config: unknown): Store } }>(
    "src/infra/store/index.ts",
    ["EventStoreFactory"],
  );
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") } });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const cause = String(created.events[0]?.["id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, cause };
}

for (const field of FIELDS) {
  it(`R10-06 fake: a legal L3 stop that also writes ${field} rolls back whole`, async () => {
    const { store, goalId, lease, cause } = await leasedFake(`r10-${field}`);
    await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
      kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
    }));
    await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
      await stopBundle(tx, cause, SMUGGLED[field]);
    })).rejects.toMatchObject({ name: "EntryNotAllowed" });
    expect(untouched(await store.getGoal(goalId))).toEqual(LIVE);
    expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
    expect(await store.findCommandByIdemKey(`stop_worker:${TASK}`)).toBeNull();
  });
}

it("R10-06 fake: a projection-only write on a stopped Goal rolls back, a dead-letter replay still commits", async () => {
  const { store, goalId, lease, cause } = await leasedFake("r10-stopped");
  // Control: the same batch without the extra field is the stop it is meant to be.
  await store.withEmergencyTx(goalId, lease, async (tx) => {
    await stopBundle(tx, cause);
  });
  const stoppedView = await store.getGoal(goalId);
  expect(untouched(stoppedView)).toEqual({
    state: "stopped", stop_reason: "internal_error", outcome: null, size: null, projection_source: "emergency", spent: ZERO_SPENT,
  });
  const events = (await store.readEvents(goalId, 0, 10)).map((event) => event["type"]);

  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.updateGoalProjection(STOP_PATCH)))
    .rejects.toMatchObject({ name: "ProjectionMismatch" });
  // R11-07: needs_turn is not on the emergency allowlist at all.
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.updateGoalProjection({ needs_turn: true, projection_source: "emergency" })))
    .rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(untouched(await store.getGoal(goalId))).toEqual(untouched(stoppedView));
  // The derived field keeps its pre-stop value: the emergency batch never writes it.
  expect((await store.getGoal(goalId))?.["needs_turn"]).toBe(true);
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(events);

  // A dead-letter replay on an already stopped Goal is the other thing this entry may do.
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.deadLetter("scheduler", 2, "delivery_count"))).resolves.toBeUndefined();
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(events);
});

// ---------- postgres ----------

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

/** Records what the server would keep: writes inside BEGIN..COMMIT, dropped by ROLLBACK. */
class MockDb {
  readonly calls: Call[] = [];
  /** Event types a COMMIT made visible. */
  readonly committedEvents: string[] = [];
  private pending: string[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("INSERT INTO events")) this.pending.push(String(params[7]));
    if (sql === "COMMIT") {
      this.committedEvents.push(...this.pending.splice(0));
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      this.pending.splice(0);
      return { rows: [] };
    }
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

function goalRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: GOAL, state: "classify", outcome: null, stop_reason: null, last_seq: 1, last_hash: HASH,
    kill_requested: false, spent: {}, budget: {}, ...extra,
  };
}

function hold(db: MockDb, goal: Record<string, unknown>): void {
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goal];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    return undefined;
  };
}

async function openPg(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: MockDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r10-em"), host_id: "host-a" });
  return store;
}

const LEASE = { holder: "h1", epoch: 1 };
const sqls = (db: MockDb): string[] => db.calls.map((call) => call.sql);

for (const field of FIELDS) {
  it(`R10-06 postgres: a legal L3 stop that also writes ${field} rolls back whole`, async () => {
    const db = new MockDb();
    hold(db, goalRow());
    const store = await openPg(db);
    await expect(store.withEmergencyTx(GOAL, LEASE, async (tx) => {
      await stopBundle(tx, CAUSE, SMUGGLED[field]);
    })).rejects.toMatchObject({ name: "EntryNotAllowed" });
    const text = sqls(db);
    expect(text).not.toContain("COMMIT");
    expect(text).toContain("ROLLBACK");
    // The refusal is the projection write, so nothing after it was even sent.
    expect(text.some((sql) => sql.includes("UPDATE goals SET state"))).toBe(false);
    expect(text.some((sql) => sql.includes("INSERT INTO outbox"))).toBe(false);
    expect(db.committedEvents).toEqual([]);
  });
}

it("R10-06 postgres: a projection-only write on a stopped Goal rolls back, a dead-letter replay still commits", async () => {
  const db = new MockDb();
  hold(db, goalRow());
  const store = await openPg(db);
  // Control: the same batch without an extra field commits.
  await expect(store.withEmergencyTx(GOAL, LEASE, async (tx) => {
    await stopBundle(tx, CAUSE);
  })).resolves.toBeUndefined();
  expect(sqls(db)).toContain("COMMIT");
  expect(db.committedEvents).toEqual(["guard.escalated", "goal.stopped"]);

  const already = new MockDb();
  hold(already, goalRow({ state: "stopped", stop_reason: "internal_error" }));
  const stoppedStore = await openPg(already);
  await expect(stoppedStore.withEmergencyTx(GOAL, LEASE, (tx) => tx.updateGoalProjection(STOP_PATCH)))
    .rejects.toMatchObject({ name: "ProjectionMismatch" });
  // R11-07: needs_turn is refused by the allowlist before any commit check.
  await expect(stoppedStore.withEmergencyTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({ needs_turn: true, projection_source: "emergency" })))
    .rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(sqls(already)).not.toContain("COMMIT");
  expect(sqls(already).filter((sql) => sql === "ROLLBACK")).toHaveLength(2);

  // A dead-letter replay on an already stopped Goal is the other thing this entry may do.
  const replay = new MockDb();
  hold(replay, goalRow({ state: "stopped", stop_reason: "internal_error", last_seq: 3 }));
  const replayStore = await openPg(replay);
  await expect(replayStore.withEmergencyTx(GOAL, LEASE, (tx) => tx.deadLetter("scheduler", 2, "delivery_count"))).resolves.toBeUndefined();
  expect(sqls(replay)).toContain("COMMIT");
  expect(sqls(replay).some((sql) => sql.includes("INSERT INTO dead_letters"))).toBe(true);
});
