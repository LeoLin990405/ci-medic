// R18-02: a GoalTx projection patch is written once, at commit. PostgreSQL
// checks a row-level CHECK per UPDATE statement, so the two-step terminal
// write (state='finished', then outcome='fixed') that R17 issued as two
// statements is refused on the first one with 23514. The patches now
// accumulate in transaction memory and the merged row is validated before a
// single UPDATE is sent. The emergency allowlist also reads the caller's own
// keys, so an unknown field is refused instead of silently stripped.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000E1";
const HASH = "ab".repeat(32);
const LEASE = { holder: "h1", epoch: 1 };
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];

interface Call {
  sql: string;
  params: readonly unknown[];
}

/** The row the goals CHECK in migrations/0003_goal_terminal_state.sql accepts. */
function terminalOneOk(state: string, outcome: string | null, stopReason: string | null): boolean {
  if (state === "stopped") {
    return outcome === null && typeof stopReason === "string" && stopReason.length > 0;
  }
  if (state === "finished") {
    return typeof outcome === "string" && outcome.length > 0 && stopReason === null;
  }
  return outcome === null && stopReason === null;
}

/**
 * A goal row that enforces the CHECK the way PostgreSQL does: on every UPDATE
 * statement, against the row that statement would store. A test double that
 * only mirrors COALESCE cannot see that the first of two split updates already
 * violates the constraint.
 */
class GoalDb {
  readonly calls: Call[] = [];
  state = "classify";
  outcome: string | null = null;
  stopReason: string | null = null;
  needsTurn = true;
  size: string | null = null;
  source = "normal";

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.goalRow()] };
    if (sql.includes("FROM goals WHERE id = $1")) return { rows: [this.goalRow()] };
    if (sql.includes("FROM goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("UPDATE goals SET state = COALESCE")) {
      const nextState = String(params[1] ?? this.state);
      const nextOutcome = params[2] == null ? this.outcome : String(params[2]);
      const nextStop = params[3] == null ? this.stopReason : String(params[3]);
      if (!terminalOneOk(nextState, nextOutcome, nextStop)) {
        throw Object.assign(
          new Error("new row for relation \"goals\" violates check constraint \"goals_terminal_state_check\""),
          { code: "23514" },
        );
      }
      this.state = nextState;
      this.outcome = nextOutcome;
      this.stopReason = nextStop;
      if (params[4] != null) this.size = String(params[4]);
      if (params[6] != null) this.needsTurn = params[6] === true || params[6] === "t";
      if (params[7] != null) this.source = String(params[7]);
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
      needs_turn: this.needsTurn, projection_source: this.source,
      spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    };
  }
}

function finishedDraft(): Record<string, unknown> {
  return {
    type: "goal.finished", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "fin:fixed",
    payload: { outcome: "fixed", summary: "done", evidence: [] },
  };
}

function stoppedDraft(): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "stop:internal_error",
    payload: { reason: "internal_error", summary: "stop", side_effects: [] },
  };
}

function guardDraft(): Record<string, unknown> {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "guard:stop",
    payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
  };
}

interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
  deadLetter(consumer: string, goalSeq: number, detector: string): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
}

interface Store {
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  withEmergencyTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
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

function updates(db: GoalDb): Call[] {
  return db.calls.filter((call) => call.sql.includes("UPDATE goals SET state = COALESCE"));
}

it("R18-02 postgres commits two split terminal patches with a single UPDATE carrying both", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r18-02-split"));
  await store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.appendEvents([finishedDraft()]);
    await tx.updateGoalProjection({ state: "finished" });
    await tx.updateGoalProjection({ outcome: "fixed", needs_turn: false });
  });
  // One statement, written after validation. The row-level CHECK never sees
  // the intermediate 'finished' row that still has a null outcome.
  const written = updates(db);
  expect(written).toHaveLength(1);
  expect(written[0]?.params[1]).toBe("finished");
  expect(written[0]?.params[2]).toBe("fixed");
  expect(written[0]?.params[6]).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(false);
  const commit = db.calls.findIndex((call) => call.sql === "COMMIT");
  const events = db.calls.findIndex((call) => call.sql.includes("INSERT INTO events"));
  expect(events).toBeGreaterThanOrEqual(0);
  expect(db.calls.findIndex((call) => call.sql.includes("UPDATE goals SET state = COALESCE"))).toBeGreaterThan(events);
  expect(db.calls.findIndex((call) => call.sql.includes("UPDATE goals SET state = COALESCE"))).toBeLessThan(commit);
  expect(await store.getGoal(GOAL)).toMatchObject({ state: "finished", outcome: "fixed" });
});

it("R18-02 postgres rolls back a split terminal combination the CHECK would reject, without committing", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r18-02-bad-split"));
  // A terminal state with no terminal event behind it is a projection
  // mismatch, and the merged row would break the CHECK anyway: the refusal
  // happens before any statement is sent, so there is nothing to undo.
  await expect(store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.updateGoalProjection({ state: "stopped" });
    await tx.updateGoalProjection({ outcome: "fixed" });
  })).rejects.toMatchObject({ name: "ProjectionMismatch" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(updates(db)).toHaveLength(0);
  expect(await store.getGoal(GOAL)).toMatchObject({ state: "classify", outcome: null });
});

it("R18-02 postgres rolls back a split terminal write that mixes a stop reason with an outcome", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r18-02-mixed"));
  // The event and the projection agree, but the accumulated row would store a
  // stop reason next to an outcome: the CHECK would reject it at COMMIT.
  await expect(store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.appendEvents([finishedDraft()]);
    await tx.updateGoalProjection({ state: "finished" });
    await tx.updateGoalProjection({ outcome: "fixed", stop_reason: "kill_switch" });
  })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(updates(db)).toHaveLength(0);
});

it("R18-02 postgres refuses an unknown emergency projection field before the patch is normalized", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r18-02-emergency"));
  // budget is not a projection field the allowlist names. Normalizing the
  // patch first drops it, so the allowlist never sees it and a batch the fake
  // engine refuses would be accepted here (C2-GUARD-01).
  await expect(store.withEmergencyTx(GOAL, LEASE, async (tx) => {
    await tx.deadLetter("scheduler", 1, "delivery_count");
    await tx.appendEvents([guardDraft(), stoppedDraft()]);
    await tx.updateGoalProjection({
      state: "stopped", stop_reason: "internal_error", projection_source: "emergency",
      budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
    });
    await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    await tx.advanceCursor("scheduler", 1);
  })).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(updates(db)).toHaveLength(0);
});

it("R18-02 a legal L3 stop batch still commits with one projection UPDATE", async () => {
  const db = new GoalDb();
  const store = await bind(db, tmp("r18-02-emergency-ok"));
  const result = await store.withEmergencyTx(GOAL, LEASE, async (tx) => {
    await tx.deadLetter("scheduler", 1, "delivery_count");
    await tx.appendEvents([guardDraft(), stoppedDraft()]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error", projection_source: "emergency" });
    await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    await tx.advanceCursor("scheduler", 1);
    return "committed";
  });
  expect(result).toBe("committed");
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
  const written = updates(db);
  expect(written).toHaveLength(1);
  expect(written[0]?.params[1]).toBe("stopped");
  expect(written[0]?.params[3]).toBe("internal_error");
  expect(written[0]?.params[7]).toBe("emergency");
  expect(await store.getGoal(GOAL)).toMatchObject({ state: "stopped", stop_reason: "internal_error" });
});

it("R18-02 the CHECK the fake enforces is the one the 0003 migration adds", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(repoPath("migrations/0003_goal_terminal_state.sql"), "utf8");
  expect(sql).toContain("state = 'stopped' AND outcome IS NULL AND stop_reason IS NOT NULL");
  expect(sql).toContain("state = 'finished' AND outcome IS NOT NULL AND stop_reason IS NULL");
  expect(sql).toContain("state NOT IN ('stopped', 'finished') AND outcome IS NULL AND stop_reason IS NULL");
});
