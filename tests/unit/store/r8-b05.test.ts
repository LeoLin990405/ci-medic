// A test hook may choose the goal id. The write path still validates and hashes.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { EVENT_PAYLOAD, ID } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = ID.goal;
const EVENT_A = ID.event;
const EVENT_B = ID.decisionEvent;
const STAMP_A = "2026-11-28T00:00:01.000Z";
const STAMP_B = "2026-11-28T00:00:02.000Z";
const CLOCK = "2026-01-01T00:00:00.000Z";
const GOAL_ID = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: CLOCK }] };
    if (sql.includes("count(*)")) return { rows: [{ n: 0 }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1, id: "row", n: 0 }] };
    return { rows: [] };
  }
}

interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<Record<string, unknown>[]>;
}

interface PgStore {
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
  ): Promise<unknown>;
}

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
  ): Promise<unknown>;
}

interface TestHooks {
  goalIdGen?: () => string;
  idGen?: () => string;
  clockOverride?: () => string;
}

function genesis(goalId: string): string {
  return createHash("sha256").update(`genesis:${goalId}`).digest("hex");
}

function goalDraft(ref: string): Record<string, unknown> {
  const payload = EVENT_PAYLOAD["goal.received"]() as Record<string, unknown>;
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: { ...payload, external_ref: ref },
  };
}

function turnDraft(cause: string): Record<string, unknown> {
  return {
    type: "agent.turn.started", v: 1, actor: "host", task_id: null, causation_id: cause,
    idem_key: "turn:hook", payload: EVENT_PAYLOAD["agent.turn.started"](),
  };
}

const CHAIN_KEYS = ["goal_id", "goal_seq", "id", "ts", "type", "prev_hash", "hash", "causation_id", "idem_key", "payload_sha256"] as const;

function link(event: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of CHAIN_KEYS) out[key] = event?.[key];
  return out;
}

function scriptedHooks(goalId: string): TestHooks {
  const ids = [EVENT_A, EVENT_B];
  const times = [STAMP_A, STAMP_B];
  return {
    goalIdGen: () => goalId,
    idGen: () => ids.shift() ?? "",
    clockOverride: () => times.shift() ?? "",
  };
}

async function openFake(hooks?: TestHooks): Promise<FakeStore> {
  const factory = await importOrFail<{
    create(kind: string, config: unknown, options?: unknown): FakeStore;
  }>("src/infra/store/index.ts", "EventStoreFactory");
  const store = factory.create("fake", {
    tenant_id: "default",
    clock: { now: () => Date.parse(CLOCK) },
  }, hooks === undefined ? undefined : { hooks });
  await store.start();
  return store;
}

async function bindPg(store: PgStore, db: MockDb, hooks?: TestHooks): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: MockDb, config: unknown, hooks?: object) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r8-goal"), host_id: "host-a" }, hooks);
}

async function chainOf(kind: "fake" | "pg", hooks: TestHooks, ref: string): Promise<Record<string, unknown>[]> {
  if (kind === "fake") {
    const store = await openFake(hooks);
    try {
      const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
      const cause = String(created.events[0]?.["id"]);
      const goalId = String(created.goal["id"]);
      const lease = await store.acquireLease(goalId, "host-a", 60_000);
      expect(lease).toEqual({ epoch: 1 });
      let appended: Record<string, unknown>[] = [];
      await store.withGoalTx(goalId, { holder: "host-a", epoch: 1 }, async (tx) => {
        appended = await tx.appendEvents([turnDraft(cause)]);
      });
      return [link(created.events[0]), link(appended[0])];
    } finally {
      await store.dispose();
    }
  }
  const db = new MockDb();
  const head = { id: "", seq: 1, hash: "" };
  db.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) {
      return [{
        id: head.id, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
        objective: "fix", last_seq: head.seq, last_hash: head.hash, kill_requested: false,
        needs_turn: true, projection_source: "normal",
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
      }];
    }
    if (sql.includes("goal_leases")) return [{ holder: "host-a", epoch: 1, live: true }];
    return undefined;
  };
  const store = {} as PgStore;
  await bindPg(store, db, hooks);
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  head.id = String(created.goal["id"]);
  head.seq = Number(created.events[0]?.["goal_seq"]);
  head.hash = String(created.events[0]?.["hash"]);
  const cause = String(created.events[0]?.["id"]);
  let appended: Record<string, unknown>[] = [];
  await store.withGoalTx(head.id, { holder: "host-a", epoch: 1 }, async (tx) => {
    appended = await tx.appendEvents([turnDraft(cause)]);
  });
  return [link(created.events[0]), link(appended[0])];
}

async function withEnv(value: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env["NODE_ENV"];
  process.env["NODE_ENV"] = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = previous;
  }
}

it("R8-05 a test goal id hook makes both stores write the same chain", async () => {
  const fake = await chainOf("fake", scriptedHooks(GOAL), "r8-goal-hook");
  const pg = await chainOf("pg", scriptedHooks(GOAL), "r8-goal-hook");
  expect(fake).toEqual(pg);
  expect(fake[0]?.["goal_id"]).toBe(GOAL);
  expect(fake[0]?.["prev_hash"]).toBe(genesis(GOAL));
  expect(fake[0]?.["id"]).toBe(EVENT_A);
  expect(fake[0]?.["ts"]).toBe(STAMP_A);
  expect(fake[1]?.["prev_hash"]).toBe(fake[0]?.["hash"]);
  expect(fake[1]?.["id"]).toBe(EVENT_B);
  expect(fake[1]?.["ts"]).toBe(STAMP_B);
  expect(fake[1]?.["goal_seq"]).toBe(2);
});

it("R8-05 an invalid goal id hook is consulted and then ignored", async () => {
  let calls = 0;
  const fake = await openFake({
    goalIdGen: () => {
      calls += 1;
      return "goal_fixed_r8";
    },
  });
  try {
    const created = await fake.createGoal({ draft: goalDraft("r8-bad-goal") }, { max_active: 4 });
    expect(calls).toBe(1);
    const goalId = String(created.goal["id"]);
    expect(goalId).toMatch(GOAL_ID);
    expect(goalId).not.toBe("goal_fixed_r8");
    expect(created.events[0]?.["prev_hash"]).toBe(genesis(goalId));
    const bad = goalDraft("r8-bad-payload");
    delete (bad["payload"] as Record<string, unknown>)["objective"];
    await expect(fake.createGoal({ draft: bad }, { max_active: 4 })).rejects.toMatchObject({ name: "InvalidEvent" });
    const cause = String(created.events[0]?.["id"]);
    const lease = await fake.acquireLease(goalId, "host-a", 60_000);
    expect(lease).toEqual({ epoch: 1 });
    await expect(fake.withGoalTx(goalId, { holder: "host-a", epoch: 1 }, async (tx) => {
      await tx.appendEvents([{
        type: "worker.started", v: 1, actor: "worker:mock", task_id: null, causation_id: cause,
        idem_key: "worker:started", payload: {},
      }]);
    })).rejects.toMatchObject({ name: "EntryNotAllowed" });
  } finally {
    await fake.dispose();
  }
});

it("R8-05 production ignores a goal id hook and still validates the draft", async () => {
  await withEnv("production", async () => {
    let calls = 0;
    const hooks: TestHooks = {
      goalIdGen: () => {
        calls += 1;
        return GOAL;
      },
    };
    const startFake = await importOrFail<
      (store: FakeStore, config: unknown, hooks?: object) => Promise<void>
    >("src/infra/store/fake/engine.ts", "startFake");
    const fake = {} as FakeStore;
    await startFake(fake, { tenant_id: "default", clock: { now: () => Date.parse(CLOCK) } }, hooks);
    const created = await fake.createGoal({ draft: goalDraft("r8-prod-fake") }, { max_active: 4 });
    expect(calls).toBe(0);
    const goalId = String(created.goal["id"]);
    expect(goalId).toMatch(GOAL_ID);
    expect(goalId).not.toBe(GOAL);
    expect(created.events[0]?.["prev_hash"]).toBe(genesis(goalId));
    const bad = goalDraft("r8-prod-bad");
    delete (bad["payload"] as Record<string, unknown>)["objective"];
    await expect(fake.createGoal({ draft: bad }, { max_active: 4 })).rejects.toMatchObject({ name: "InvalidEvent" });

    const db = new MockDb();
    const pg = {} as PgStore;
    await bindPg(pg, db, hooks);
    const pgCreated = await pg.createGoal({ draft: goalDraft("r8-prod-pg") }, { max_active: 4 });
    expect(calls).toBe(0);
    const pgId = String(pgCreated.goal["id"]);
    expect(pgId).toMatch(GOAL_ID);
    expect(pgId).not.toBe(GOAL);
    expect(pgCreated.events[0]?.["prev_hash"]).toBe(genesis(pgId));

    const factory = await importOrFail<{
      create(kind: string, config: unknown, options?: unknown): FakeStore;
    }>("src/infra/store/index.ts", "EventStoreFactory");
    expect(() => factory.create("fake", { tenant_id: "default" }, { hooks })).toThrow(/factory_invalid_config/);
  });
});
