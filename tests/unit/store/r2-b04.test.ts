// Tenant predicates and jsonb binding. The mock records the SQL the store
// actually sends. An owner-seeded row from another tenant is returned only
// when that SQL does not bind this instance's tenant.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const require = createRequire(import.meta.url);
const prepareValue = require("pg/lib/utils.js").prepareValue as (value: unknown) => string;

const TENANT = "t2";
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const HASH = "ab".repeat(32);
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1, generation: 1, count: 1 }] };
    return { rows: [] };
  }
}

interface Store {
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  getTask(taskId: string): Promise<Record<string, unknown> | null>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  readSnapshot(goalId: string): Promise<{ events: readonly Record<string, unknown>[] } | null>;
  listKillPending(): Promise<string[]>;
  renewLease(goalId: string, holder: string, epoch: number, ttl: number): Promise<boolean>;
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: {
      upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
      updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
    }) => Promise<T>,
  ): Promise<T>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "other", state: "classify", outcome: null, stop_reason: null,
    objective: "other tenant", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
    size: null, request_hash: HASH, source: "api", external_ref: "other",
  };
}

function eventRow(): Record<string, unknown> {
  return {
    tenant_id: "other", goal_id: GOAL, goal_seq: 1, id: "e_01JD00000000000000000000E1",
    ts: "2026-11-28T00:00:00.000Z", task_id: null, causation_id: null, type: "goal.received",
    v: 1, actor: "trigger", payload: {}, payload_sha256: HASH, idem_key: "root:goal.received",
    prev_hash: HASH, hash: HASH,
  };
}

function bound(sql: string, params: readonly unknown[]): boolean {
  return sql.includes("tenant_id") && params.includes(TENANT);
}

function seedOtherTenant(db: MockDb): void {
  db.handler = (sql, params) => {
    const visible = bound(sql, params);
    if (sql.includes("FROM goals") && (sql.includes("WHERE id") || sql.includes("last_seq"))) return visible ? [] : [goalRow()];
    if (sql.includes("FROM events")) return visible ? [] : [eventRow()];
    if (sql.includes("FROM artifact_refs")) return visible ? [] : [{ present: 1 }];
    if (sql.includes("FROM tasks")) return visible ? [] : [{ id: TASK, goal_id: GOAL, tenant_id: "other", scope_globs: ["src/**"] }];
    if (sql.includes("FROM outbox")) return visible ? [] : [{
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "pending",
      payload: {}, idem_key: "start", attempts: 0, slot_held: false, error_code: null, rearm_count: 0,
    }];
    if (sql.includes("kill_requested") && sql.includes("FROM goals")) return visible ? [] : [{ id: GOAL }];
    if (sql.includes("goal_leases")) return visible ? [] : [{ holder: "h1", epoch: 1, live: true }];
    return undefined;
  };
}

async function open(db: MockDb, dataDir: string): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: MockDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: TENANT, data_dir: dataDir, host_id: "host-a" });
  return store;
}

function plantBlob(dataDir: string, bytes: Buffer): string {
  const sha = createHash("sha256").update(bytes).digest("hex");
  const root = join(dataDir, "blobs");
  const dir = join(root, sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  chmodSync(root, 0o700);
  writeFileSync(join(dir, sha), bytes);
  return sha;
}

it("C2-TX-01a an other-tenant row is not readable or renewable", async () => {
  const dir = tmp("tenant");
  const sha = plantBlob(dir, Buffer.from("other-tenant"));
  const db = new MockDb();
  seedOtherTenant(db);
  const store = await open(db, dir);
  expect(await store.getGoal(GOAL)).toBeNull();
  expect(await store.readSnapshot(GOAL)).toBeNull();
  expect(await store.readEvents(GOAL, 0, 50)).toEqual([]);
  expect(await store.getTask(TASK)).toBeNull();
  expect(await store.getCommand(OUTBOX)).toBeNull();
  expect(await store.getArtifact(GOAL, sha)).toBeNull();
  expect(await store.listKillPending()).toEqual([]);
  expect(await store.renewLease(GOAL, "h1", 1, 1500)).toBe(false);
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => undefined)).rejects.toMatchObject({
    name: "GoalNotFound",
  });
});

it("C2-TX-01a scope_globs is jsonb text and the upsert cannot cross tenants", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    return undefined;
  };
  const store = await open(db, tmp("globs"));
  await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.updateGoalProjection({ state: "classify", needs_turn: true });
    await tx.upsertTaskProjection({
      id: TASK, role: "worker", objective: "do the task", scope_globs: ["src/**"], result: null,
    });
    await tx.upsertTaskProjection({
      id: TASK, role: "worker", objective: "empty", scope_globs: [],
    });
  });
  const upserts = db.calls.filter((call) => call.sql.includes("INSERT INTO tasks"));
  expect(upserts).toHaveLength(2);
  expect(upserts[0]?.params[8]).toBe(JSON.stringify(["src/**"]));
  expect(upserts[1]?.params[8]).toBe(JSON.stringify([]));
  expect(upserts[0]?.sql).toContain("$9::jsonb");
  expect(upserts[0]?.sql).toContain("tasks.tenant_id = EXCLUDED.tenant_id");
  expect(upserts[0]?.params[0]).toBe(TENANT);
  expect(Array.isArray(upserts[0]?.params[8])).toBe(false);
  expect(Array.isArray(upserts[1]?.params[8])).toBe(false);
  const update = db.calls.find((call) => call.sql.startsWith("UPDATE goals SET"));
  expect(update?.sql).toContain("AND tenant_id =");
  expect(update?.params).toContain(TENANT);
});

it("C2-ART-02 the factory accepts a non-default tenant id", async () => {
  const factory = await importOrFail<{
    create(kind: string, config: unknown): unknown;
  }>("src/infra/store/factory.ts", "EventStoreFactory");
  expect(() => factory.create("postgres", {
    database_url: "postgres://localhost/cimedic",
    tenant_id: TENANT,
  })).not.toThrow();
  expect(() => factory.create("postgres", {
    database_url: "postgres://localhost/cimedic",
    tenant_id: "t2;drop",
  })).toThrow(/\/tenant_id/);
  expect(() => factory.create("postgres", {
    database_url: "postgres://localhost/cimedic",
  })).not.toThrow();
});

it("pg prepareValue encodes a javascript array as a postgres array, not jsonb", () => {
  expect(prepareValue(["src/**"])).toBe('{"src/**"}');
  expect(prepareValue([])).toBe("{}");
  expect(prepareValue(JSON.stringify(["src/**"]))).toBe('["src/**"]');
  expect(prepareValue(JSON.stringify([]))).toBe("[]");
});
