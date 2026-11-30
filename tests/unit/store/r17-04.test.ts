// R17-04: the pg driver boundary normalizes code-less connection errors and
// 57P02, a caller fn error that carries a code passes through untouched, and a
// K1-committed kill keeps partial + kill_id on both failure shapes.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const KILL = `kill-${"a".repeat(32)}`;
const REQUEST = "r_01JD00000000000000000000R1";
const ACTOR = "operator:operator";
const CAUSE = "e_01JD00000000000000000000E1";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type FailMode = "codeless" | "57p02" | "none";

interface PgStore {
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<{ goal_ids: string[] }>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: () => Promise<T>): Promise<T>;
}

class KillSession {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => undefined },
    socket: { destroy: (): void => undefined },
  };
  killState: "absent" | "registered" | "completed" = "absent";
  durableCompletes = 0;
  operatorKillCount = 0;
  auditCount = 0;
  stopCommandCount = 0;
  private commits = 0;
  private txComplete = false;
  private failedBefore = false;

  constructor(readonly mode: FailMode) {}

  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql === "BEGIN") {
      this.txComplete = false;
      return { rows: [] };
    }
    if (sql === "ROLLBACK") return { rows: [] };
    if (sql === "COMMIT") {
      this.commits += 1;
      if (this.txComplete) {
        this.killState = "completed";
        this.durableCompletes += 1;
      }
      return { rows: [] };
    }
    if (sql.includes("lock_timeout") && !this.failedBefore) {
      this.failedBefore = true;
      if (this.mode === "codeless") throw new Error("Client has encountered a connection error and is not queryable");
      if (this.mode === "57p02") throw Object.assign(new Error("terminating connection due to administrator command"), { code: "57P02" });
    }
    if (sql.includes("INSERT INTO kill_requests")) {
      if (this.killState === "absent") this.killState = "registered";
      return { rows: [] };
    }
    if (sql.includes("FROM kill_requests")) {
      if (this.killState === "absent") return { rows: [] };
      return { rows: [{ kill_id: KILL, scope: "goal", target: GOAL, actor: ACTOR, state: this.killState, request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }] };
    }
    if (sql.includes("UPDATE kill_requests") && sql.includes("completed")) {
      this.txComplete = true;
      return { rows: [] };
    }
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-29T00:00:00.000Z" }] };
    if (sql.includes("type = 'goal.received'")) return { rows: [{ id: CAUSE }] };
    if (sql.includes("DISTINCT task_id")) return { rows: [{ task_id: TASK }] };
    if (sql.includes("INSERT INTO events")) {
      if (params[7] === "operator.kill") this.operatorKillCount += 1;
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO operator_audit")) {
      this.auditCount += 1;
      return { rows: [] };
    }
    if (sql.includes("INSERT INTO outbox")) {
      this.stopCommandCount += 1;
      return { rows: [] };
    }
    void params;
    return { rows: [] };
  }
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

function meta(): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  };
}

function settle(pending: Promise<unknown>): Promise<unknown> {
  return pending.then((value) => value, (error: unknown) => error);
}

async function bind(store: PgStore, client: { query(sql: string, params?: readonly unknown[]): Promise<{ rows: Rows }> }, dir: string): Promise<void> {
  const bindPostgres = await importOrFail<
    (s: PgStore, c: { query(sql: string, params?: readonly unknown[]): Promise<{ rows: Rows }> }, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, client, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
}

it("R17-04 a code-less driver connection error in a normal read becomes StoreUnavailable", async () => {
  const client = {
    async query(): Promise<{ rows: Rows }> {
      throw new Error("Client has encountered a connection error and is not queryable");
    },
  };
  const store = {} as PgStore;
  await bind(store, client, tmp("r17-04-read"));
  await expect(store.getGoal(GOAL)).rejects.toMatchObject({ name: "StoreUnavailable" });
});

it("R17-04 a caller fn error that carries a code passes through untouched", async () => {
  const db = {
    async query(sql: string): Promise<{ rows: Rows }> {
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
      if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
      if (sql.includes("FROM goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
      return { rows: [] };
    },
  };
  const store = {} as PgStore;
  await bind(store, db, tmp("r17-04-caller"));
  const error = await settle(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    throw Object.assign(new Error("boom"), { code: "23514" });
  }));
  expect(error).toMatchObject({ name: "Error", code: "23514", message: "boom" });
});

it("R17-04 a code-less driver error inside K2 after K1 keeps partial and kill_id, and the retry commits K2 once", async () => {
  const session = new KillSession("codeless");
  const store = {} as PgStore;
  await bind(store, session, tmp("r17-04-codeless-kill"));
  const first = await settle(store.requestKill(GOAL, ACTOR, KILL, meta()));
  expect(first).toMatchObject({ name: "StoreUnavailable", partial: true, kill_id: KILL });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  expect(session.durableCompletes).toBe(1);
  expect(session.operatorKillCount).toBe(1);
  expect(session.auditCount).toBe(1);
  expect(session.stopCommandCount).toBe(1);
});

it("R17-04 a 57P02 before the K2 COMMIT keeps partial and kill_id, and the retry commits K2 once", async () => {
  const session = new KillSession("57p02");
  const store = {} as PgStore;
  await bind(store, session, tmp("r17-04-57p02-kill"));
  const first = await settle(store.requestKill(GOAL, ACTOR, KILL, meta()));
  expect(first).toMatchObject({ name: "StoreUnavailable", partial: true, kill_id: KILL });
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  expect(session.durableCompletes).toBe(1);
  expect(session.operatorKillCount).toBe(1);
  expect(session.auditCount).toBe(1);
  expect(session.stopCommandCount).toBe(1);
});
