// R19-02: the last authoritative lease check must run AFTER the single merged
// `UPDATE goals`, immediately before COMMIT. `FOR SHARE` keeps the lease row
// from being rewritten, but it cannot stop the database clock from walking past
// `expires_at` while the projection statement waits, so a lease that expires
// during the UPDATE must roll the whole transaction back.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000E1";
const HASH = "ab".repeat(32);
const LEASE = { holder: "h1", epoch: 1 };
const tmp = useTmpDirs();

interface Call {
  readonly sql: string;
  readonly index: number;
}

/**
 * A goal row driven by a database clock. The lease expires at `expiresAtMs`;
 * the projection UPDATE advances the clock past it, which is exactly what
 * happens when PostgreSQL walks past `lease_expires_at` while the statement is
 * in flight.
 */
class ClockGoalDb {
  readonly calls: Call[] = [];
  clockMs = 0;
  expiresAtMs = 1_000;
  leaseReads = 0;
  /** Whether the projection UPDATE walks the clock past the lease expiry. */
  crossOnUpdate = false;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    const index = this.calls.length;
    this.calls.push({ sql, index });
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals WHERE id = $1")) {
      return {
        rows: [{
          id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
          objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
          needs_turn: true, projection_source: "normal",
          spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
          budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
        }],
      };
    }
    if (sql.includes("FROM goal_leases")) {
      this.leaseReads += 1;
      return { rows: [{ holder: "h1", epoch: 1, live: this.clockMs < this.expiresAtMs }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("UPDATE goals SET state = COALESCE")) {
      // The projection write is the slow statement: the clock crosses the lease
      // expiry while it runs, before the final authoritative check.
      if (this.crossOnUpdate) this.clockMs = this.expiresAtMs + 1;
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO events")) return { rows: [] };
    if (sql.includes("UPDATE goals SET last_seq")) return { rows: [] };
    if (sql.includes("FROM events WHERE goal_id = $1 AND idem_key")) return { rows: [] };
    if (sql.includes("type IN ('goal.stopped', 'goal.finished')")) return { rows: [] };
    if (sql.includes("ORDER BY goal_seq DESC")) return { rows: [{ id: CAUSE }] };
    return { rows: [] };
  }

  firstIndex(match: string): number {
    return this.calls.findIndex((call) => call.sql.includes(match));
  }
}

function progressDraft(): Record<string, unknown> {
  return {
    type: "task.created", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: "task.created:r19-02",
    payload: {
      task_id: TASK, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "do the task", scope_globs: ["src/**"], attempt: 1, retry_of: null,
      workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
}

interface Store {
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
}

async function bind(db: ClockGoalDb): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: ClockGoalDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r19-02"), host_id: "host-a" });
  return store;
}

it("R19-02 a lease that expires during UPDATE goals rolls the transaction back with LeaseLost", async () => {
  const db = new ClockGoalDb();
  db.crossOnUpdate = true;
  const store = await bind(db);
  let thrown: unknown;
  try {
    await store.withGoalTx(GOAL, LEASE, async (tx) => {
      await tx.appendEvents([progressDraft()]);
      await tx.updateGoalProjection({ needs_turn: false });
    });
  } catch (error) {
    thrown = error;
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("LeaseLost");
  // The merged projection UPDATE was sent, and the final authoritative lease
  // check ran after it.
  const updateAt = db.firstIndex("UPDATE goals SET state = COALESCE");
  expect(updateAt).toBeGreaterThanOrEqual(0);
  const leaseReads = db.calls.filter((call) => call.sql.includes("FROM goal_leases"));
  expect(leaseReads).toHaveLength(2);
  expect(leaseReads[1]?.index ?? -1).toBeGreaterThan(updateAt);
  // Nothing reached the database: no commit, and the doorbell never landed.
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(db.firstIndex("pg_notify")).toBeGreaterThanOrEqual(0);
  expect(db.firstIndex("COMMIT")).toBe(-1);
}, 20_000);

it("R19-02 a lease that is still live at COMMIT keeps the merged UPDATE and the doorbell", async () => {
  const db = new ClockGoalDb();
  const store = await bind(db);
  await store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.appendEvents([progressDraft()]);
    await tx.updateGoalProjection({ needs_turn: false });
  });
  const updateAt = db.firstIndex("UPDATE goals SET state = COALESCE");
  const leaseReads = db.calls.filter((call) => call.sql.includes("FROM goal_leases"));
  expect(leaseReads).toHaveLength(2);
  expect(leaseReads[1]?.index ?? -1).toBeGreaterThan(updateAt);
  const commitAt = db.firstIndex("COMMIT");
  expect(commitAt).toBeGreaterThan(updateAt);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(false);
}, 20_000);
