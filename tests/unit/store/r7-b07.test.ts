// An abort after the goal lock must cancel the later task-row wait.
// A known secret must not be copied into a serialized store error.
// Test hooks choose event ids and timestamps, then the normal write path still runs.
import { expect, it } from "vitest";
import { EVENT_PAYLOAD, ID } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const SECRET = "alphasecretvalue01";
const EVENT_A = ID.event;
const EVENT_B = ID.decisionEvent;
const STAMP_A = "2026-11-28T00:00:01.000Z";
const STAMP_B = "2026-11-28T00:00:02.000Z";
const CLOCK = "2026-01-01T00:00:00.000Z";
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: CLOCK }] };
    if (sql.includes("count(*)")) return { rows: [{ n: 0 }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1, id: "row", n: 0 }] };
    return { rows: [] };
  }
}

interface GoalTx {
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
}

interface PgStore {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
    opts?: { signal?: { aborted: boolean } },
  ): Promise<unknown>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<unknown>;
  getArtifact(goalId: string, sha: string): Promise<unknown>;
}

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  renewLease(goalId: string, holder: string, epoch: number, ttl: number): Promise<unknown>;
  releaseLease(goalId: string, holder: string, epoch: number): Promise<unknown>;
  revokeLease(goalId: string, holder: string, epoch: number): Promise<unknown>;
  getGoal(goalId: string): Promise<unknown>;
  readEvents(goalId: string, after: number, limit: number): Promise<Record<string, unknown>[]>;
  readSnapshot(goalId: string): Promise<unknown>;
  getArtifact(goalId: string, sha: string): Promise<unknown>;
  putArtifact(goalId: string, kind: "ci_log", bytes: Uint8Array): Promise<unknown>;
  countRecentEvents(goalId: string, windowS: number, query: { exclude_types: readonly string[] }): Promise<unknown>;
  noteDelivery(goalId: string, lease: { holder: string; epoch: number }, consumer: string, seq: number): Promise<unknown>;
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
  ): Promise<unknown>;
  withEmergencyTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
  ): Promise<unknown>;
}

interface TestHooks {
  idGen?: () => string;
  clockOverride?: () => string;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: "ab".repeat(32), kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function goalDraft(ref: string): Record<string, unknown> {
  const payload = EVENT_PAYLOAD["goal.received"]() as Record<string, unknown>;
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: { ...payload, external_ref: ref },
  };
}

function turnDraft(cause: string, idem: string): Record<string, unknown> {
  return {
    type: "agent.turn.started", v: 1, actor: "host", task_id: null, causation_id: cause,
    idem_key: idem, payload: EVENT_PAYLOAD["agent.turn.started"](),
  };
}

async function settle(run: () => Promise<unknown>): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    return error;
  }
}

function asError(value: unknown): { toJSON(): Record<string, unknown> } {
  if (typeof value === "object" && value !== null && "toJSON" in value && typeof value.toJSON === "function") {
    return value as { toJSON(): Record<string, unknown> };
  }
  throw new Error("expected a store error");
}

async function bindPg(store: PgStore, db: MockDb, config: unknown, hooks?: TestHooks, checkout?: () => MockDb): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: MockDb, config: unknown, hooks?: object, listen?: undefined, lane?: { checkout: () => MockDb }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, config, hooks, undefined, checkout === undefined ? undefined : { checkout });
}

async function openFake(secrets: readonly string[], hooks?: TestHooks): Promise<FakeStore> {
  const factory = await importOrFail<{
    create(kind: string, config: unknown, options?: unknown): FakeStore;
  }>("src/infra/store/index.ts", "EventStoreFactory");
  const store = factory.create("fake", {
    knownSecrets: [...secrets],
    clock: { now: () => Date.parse(CLOCK) },
  }, hooks === undefined ? undefined : { hooks });
  await store.start();
  return store;
}

async function until(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error("task lock did not start");
}

it("R7-07 abort after the goal lock cancels the task-row wait and rolls back", async () => {
  const main = new MockDb();
  const lane = new MockDb();
  let taskStarted = false;
  let finishTask: (error?: Error) => void = () => undefined;
  let fallback: ReturnType<typeof setTimeout> | undefined;
  const blocked = new Promise<Rows>((resolve, reject) => {
    finishTask = (error) => {
      if (fallback !== undefined) clearTimeout(fallback);
      if (error === undefined) resolve([{ goal_id: GOAL }]);
      else reject(error);
    };
  });
  // Until the engine awaits it, this is the only handler a rejection of the wait has.
  void blocked.catch(() => undefined);
  main.handler = (sql) => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 42 }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      taskStarted = true;
      // Armed here and not at creation. Loading the engine can take longer
      // than the timeout under load, and a wait that expired before it began
      // fails with 57014 before the abort is ever sent.
      fallback = setTimeout(() => {
        finishTask(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
      }, 250);
      return blocked;
    }
    if (sql.includes("INSERT INTO tasks")) return [{ id: TASK }];
    return undefined;
  };
  lane.handler = (sql, params) => {
    if (sql.includes("pg_cancel_backend")) {
      finishTask(new Error("canceling statement due to user request"));
      return [{ pg_cancel_backend: params[0] === 42 }];
    }
    return [];
  };
  const store = {} as PgStore;
  await bindPg(store, main, { tenant_id: "default", data_dir: tmp("r7-abort"), host_id: "host-a" }, undefined, () => lane);
  let finished = false;
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection({
      id: TASK, role: "worker", objective: "do the task", scope_globs: ["src/**"],
    });
    finished = true;
    return "committed";
  }, { signal: controller.signal });
  await until(() => taskStarted);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "Aborted" });
  expect(finished).toBe(false);
  const cancels = lane.calls.filter((call) => call.sql.includes("pg_cancel_backend"));
  expect(cancels).toHaveLength(1);
  expect(cancels[0]?.params[0]).toBe(42);
  expect(main.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(main.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  finishTask(new Error("released"));
  await pending.catch(() => undefined);
});

it("R7-07 a known secret never reaches a serialized error on either backend", async () => {
  const fake = await openFake([SECRET]);
  try {
    const calls: Array<() => Promise<unknown>> = [
      () => fake.acquireLease(SECRET, "holder", 1000),
      () => fake.getArtifact(SECRET, "zz"),
      () => fake.putArtifact(SECRET, "ci_log", Uint8Array.from([1])),
      () => fake.countRecentEvents(SECRET, 60, { exclude_types: [] }),
      () => fake.readEvents(SECRET, 0, 501),
      () => fake.renewLease(SECRET, "holder", 1, 1000),
      () => fake.releaseLease(SECRET, "holder", 1),
      () => fake.revokeLease(SECRET, "holder", 1),
      () => fake.getGoal(SECRET),
      () => fake.readSnapshot(SECRET),
      () => fake.noteDelivery(SECRET, { holder: "holder", epoch: 1 }, "scheduler", 1),
      () => fake.withGoalTx(SECRET, { holder: "holder", epoch: 1 }, async () => "no"),
      () => fake.withEmergencyTx(SECRET, { holder: "holder", epoch: 1 }, async () => "no"),
    ];
    for (const run of calls) {
      const error = await settle(run);
      expect(error).toMatchObject({
        name: "InvalidEvent",
        errors: [{ path: "/goal_id", code: "secret_in_structural_field" }],
      });
      expect(JSON.stringify(asError(error).toJSON())).not.toContain(SECRET);
    }
    const missing = await settle(() => fake.acquireLease(GOAL, "holder", 1000));
    expect(missing).toMatchObject({ name: "GoalNotFound", goal_id: GOAL });
  } finally {
    await fake.dispose();
  }

  const db = new MockDb();
  const pg = {} as PgStore;
  await bindPg(pg, db, {
    tenant_id: "default", data_dir: tmp("r7-secret"), host_id: "host-a", known_secrets: [SECRET],
  });
  for (const run of [
    () => pg.acquireLease(SECRET, "holder", 1000),
    () => pg.getArtifact(SECRET, "zz"),
  ]) {
    const error = await settle(run);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/goal_id", code: "secret_in_structural_field" }],
    });
    expect(JSON.stringify(asError(error).toJSON())).not.toContain(SECRET);
    expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  }
});

it("R7-07 test hooks set each event id and timestamp once", async () => {
  const ids = [EVENT_A, EVENT_B];
  const times = [STAMP_A, STAMP_B];
  const hooks: TestHooks = {
    idGen: () => ids.shift() ?? "",
    clockOverride: () => times.shift() ?? "",
  };
  const fake = await openFake([], hooks);
  try {
    const created = await fake.createGoal({ draft: goalDraft("hook-root") }, { max_active: 4 });
    expect(String(created.goal["id"])).toMatch(/^g_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(created.events[0]?.["id"]).toBe(EVENT_A);
    expect(created.events[0]?.["ts"]).toBe(STAMP_A);
    const goalId = String(created.goal["id"]);
    const lease = await fake.acquireLease(goalId, "host-a", 60_000);
    expect(lease).toEqual({ epoch: 1 });
    await fake.withGoalTx(goalId, { holder: "host-a", epoch: 1 }, async (tx) => {
      const appended = await tx.appendEvents([turnDraft(String(created.events[0]?.["id"]), "turn:hook")]);
      expect(appended[0]?.["id"]).toBe(EVENT_B);
      expect(appended[0]?.["ts"]).toBe(STAMP_B);
    });
    const stored = await fake.readEvents(goalId, 0, 10);
    expect(stored.map((event) => event["id"])).toEqual([EVENT_A, EVENT_B]);
    expect(stored.map((event) => event["ts"])).toEqual([STAMP_A, STAMP_B]);
    expect(ids).toEqual([]);
    expect(times).toEqual([]);
  } finally {
    await fake.dispose();
  }

  const pgIds = [EVENT_A];
  const pgTimes = [STAMP_A];
  const db = new MockDb();
  const pg = {} as PgStore;
  await bindPg(pg, db, { tenant_id: "default", data_dir: tmp("r7-hooks"), host_id: "host-a" }, {
    idGen: () => pgIds.shift() ?? "",
    clockOverride: () => pgTimes.shift() ?? "",
  });
  const created = await pg.createGoal({ draft: goalDraft("pg-hook") }, { max_active: 4 });
  expect(String(created.goal["id"])).toMatch(/^g_[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(created.events[0]?.["id"]).toBe(EVENT_A);
  expect(created.events[0]?.["ts"]).toBe(STAMP_A);
  expect(pgIds).toEqual([]);
  expect(pgTimes).toEqual([]);
});

it("R7-07 junk hooks still reject a bad payload and a disallowed type", async () => {
  const fake = await openFake([], {
    idGen: () => "not-an-event-id",
    clockOverride: () => "yesterday",
  });
  try {
    const bad = goalDraft("bad-payload");
    const payload = bad["payload"] as Record<string, unknown>;
    delete payload["objective"];
    await expect(fake.createGoal({ draft: bad }, { max_active: 4 })).rejects.toMatchObject({ name: "InvalidEvent" });
    const created = await fake.createGoal({ draft: goalDraft("junk-hooks") }, { max_active: 4 });
    const id = String(created.events[0]?.["id"]);
    const cause = id;
    expect(id).toMatch(/^e_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(id).not.toBe("not-an-event-id");
    expect(created.events[0]?.["ts"]).toBe(CLOCK);
    const goalId = String(created.goal["id"]);
    const lease = await fake.acquireLease(goalId, "host-a", 60_000);
    expect(lease).toEqual({ epoch: 1 });
    await expect(fake.withGoalTx(goalId, { holder: "host-a", epoch: 1 }, async (tx) => {
      await tx.appendEvents([{
        type: "worker.started", v: 1, actor: "worker:mock", task_id: null, causation_id: cause,
        idem_key: "worker:started", payload: {},
      }]);
    })).rejects.toMatchObject({ name: "EntryNotAllowed" });
    await expect(fake.withGoalTx(goalId, { holder: "host-a", epoch: 1 }, async (tx) => {
      await tx.appendEvents([{
        type: "agent.turn.started", v: 1, actor: "host", task_id: null, causation_id: cause,
        idem_key: "turn:empty", payload: {},
      }]);
    })).rejects.toMatchObject({ name: "InvalidEvent" });
  } finally {
    await fake.dispose();
  }
});
