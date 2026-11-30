// R17-03: one normalized projection patch feeds validation, the in-transaction
// accumulator, and the SQL bind; sequential updates accumulate with the same
// COALESCE semantics the SQL uses; and the schema enforces the terminal oneOf.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const CAUSE = "e_01JD00000000000000000000E1";
const HASH = "ab".repeat(32);
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];

interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
}

interface Store {
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
}

class GoalDb {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  state = "classify";
  outcome: string | null = null;
  stopReason: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.goalRow()] };
    if (sql.includes("FROM goals WHERE id = $1")) return { rows: [this.goalRow()] };
    if (sql.includes("FROM goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("UPDATE goals SET state = COALESCE")) {
      const nextState = params[1] ?? this.state;
      const nextOutcome = params[2] ?? this.outcome;
      const nextStop = params[3] ?? this.stopReason;
      // The row-level CHECK of migrations/0003_goal_terminal_state.sql, per
      // statement: an intermediate terminal row is refused here, the way
      // PostgreSQL refuses it with 23514.
      const legal = nextState === "stopped"
        ? nextOutcome === null && nextStop !== null
        : nextState === "finished"
          ? nextOutcome !== null && nextStop === null
          : nextOutcome === null && nextStop === null;
      if (!legal) {
        throw Object.assign(
          new Error("new row for relation \"goals\" violates check constraint \"goals_terminal_state_check\""),
          { code: "23514" },
        );
      }
      this.state = String(nextState);
      this.outcome = nextOutcome === null ? null : String(nextOutcome);
      this.stopReason = nextStop === null ? null : String(nextStop);
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO events")) return { rows: [] };
    if (sql.includes("UPDATE goals SET last_seq")) return { rows: [] };
    if (sql.includes("FROM events WHERE goal_id = $1 AND idem_key")) return { rows: [] };
    if (sql.includes("type IN ('goal.stopped', 'goal.finished')")) return { rows: [] };
    if (sql.includes("ORDER BY goal_seq DESC")) return { rows: [{ id: CAUSE }] };
    return { rows: [] };
  }

  private goalRow(): Record<string, unknown> {
    return {
      id: GOAL, tenant_id: "default", state: this.state, outcome: this.outcome, stop_reason: this.stopReason,
      objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
      needs_turn: true, projection_source: "normal",
      spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    };
  }
}

function stoppedDraft(): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "stop:now",
    payload: { reason: "kill_switch", summary: "stop", side_effects: [] },
  };
}

function finishedDraft(): Record<string, unknown> {
  return {
    type: "goal.finished", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "fin:fixed",
    payload: { outcome: "fixed", summary: "done", evidence: [] },
  };
}

async function bind(db: GoalDb, dir: string): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: GoalDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  return store;
}

it("R17-03 postgres rejects a projection patch whose fields come from prototype getters", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r17-03-getter"));
  const getterPatch = Object.create({ get outcome() { return "fixed"; } }) as Record<string, unknown>;
  getterPatch.state = "finished";
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.updateGoalProjection(getterPatch);
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R17-03 postgres rolls back two sequential updates that mix an outcome with a stop reason", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r17-03-two"));
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.updateGoalProjection({ outcome: "fixed" });
    await tx.appendEvents([stoppedDraft()]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch", outcome: undefined });
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R17-03 postgres accumulates optional fields across sequential updates and commits", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r17-03-ok"));
  await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.appendEvents([finishedDraft()]);
    await tx.updateGoalProjection({ state: "finished" });
    await tx.updateGoalProjection({ outcome: "fixed", needs_turn: false });
  });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
  // One UPDATE at COMMIT carries the accumulated row. The row-level CHECK
  // would refuse the first statement of a two-statement split.
  const updates = db.calls.filter((call) => call.sql.includes("UPDATE goals SET state = COALESCE"));
  expect(updates).toHaveLength(1);
  expect(updates[0]?.params[1]).toBe("finished");
  expect(updates[0]?.params[2]).toBe("fixed");
  expect(updates[0]?.params[6]).toBe(false);
  expect(db.calls.findIndex((call) => call.sql === "COMMIT"))
    .toBeGreaterThan(db.calls.findIndex((call) => call.sql.includes("UPDATE goals SET state = COALESCE")));
  expect((await store.getGoal(GOAL))?.["state"]).toBe("finished");
});

it("R17-03 the schema enforces the terminal oneOf with a CHECK constraint", () => {
  const sql = readFileSync(repoPath("migrations/0003_goal_terminal_state.sql"), "utf8");
  expect(sql).toContain("state = 'stopped' AND outcome IS NULL AND stop_reason IS NOT NULL");
  expect(sql).toContain("state = 'finished' AND outcome IS NOT NULL AND stop_reason IS NULL");
  expect(sql).toContain("state NOT IN ('stopped', 'finished') AND outcome IS NULL AND stop_reason IS NULL");
});
