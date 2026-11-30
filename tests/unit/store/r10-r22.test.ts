// R10, stop-wait item A1 C06 / A2 C5 (R22). C1 on this branch rejects the real
// (stop_worker claim, start_worker target) pair, so the store re-validates the
// batch with the start_worker's identity. That fallback cannot tell a forged
// exit from the authorized one. The local checks in gateStop run first and are
// what refuses them. This file pins those checks; it is green on a7a208e and is
// not a red-green pair. The identity fallback itself waits for C1 (H-18).
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OTHER_TASK = "t_01JD00000000000000000000T2";
const STOP = "o_01JD00000000000000000000B1";
const START = "o_01JD00000000000000000000B2";
const OTHER_START = "o_01JD00000000000000000000B3";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const TENANT = "t2";
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

interface Store {
  completeCommand(
    outboxId: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
  ): Promise<{ ok: boolean }>;
}

class MockDb {
  readonly calls: Call[] = [];

  constructor(private readonly stopIdem: string) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return { rows: [stopRow(this.stopIdem)] };
    if (sql.includes("kind = $3")) return { rows: [startRow()] };
    return { rows: [] };
  }

  exits(): number {
    return this.calls.filter((call) => call.sql.includes("INSERT INTO events") && call.params.includes("worker.exited")).length;
  }
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: TENANT, state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function stopRow(idem: string): Record<string, unknown> {
  return {
    id: STOP, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    idem_key: idem, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    fingerprint: "fp", rearm_count: 0, fresh: true,
  };
}

/** The exhausted start_worker the stop-exception authorizes. */
function startRow(): Record<string, unknown> {
  return {
    id: START, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "dead",
    error_code: "claims_exhausted", spawn_intent_at: "2026-11-28T00:00:00.000Z",
    idem_key: `start_worker:${TASK}`, slot_held: true,
  };
}

function exitDraft(change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `${START}:worker.exited`,
    payload: { task_id: TASK, outbox_id: START, exit_code: null, signal: null, reason: "crashed", duration_ms: 0, detail: "" },
    ...change,
  };
}

async function open(stopIdem = `stop_worker:${TASK}`): Promise<{ store: Store; db: MockDb }> {
  const bindPostgres = await importOrFail<(store: Store, client: MockDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const db = new MockDb(stopIdem);
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: TENANT, data_dir: tmp("r10-r22"), host_id: "host-a" });
  return { store, db };
}

function refused(db: MockDb): { exits: number; committed: boolean; rolledBack: boolean } {
  const text = db.calls.map((call) => call.sql);
  return { exits: db.exits(), committed: text.includes("COMMIT"), rolledBack: text.includes("ROLLBACK") };
}

const REFUSED = { exits: 0, committed: false, rolledBack: true };

it("R10 R22 seam: the authorized stop-exception exit is accepted", async () => {
  const { store, db } = await open();
  expect(await store.completeCommand(STOP, TOKEN, [exitDraft()])).toEqual({ ok: true });
  expect({ exits: db.exits(), committed: db.calls.some((call) => call.sql === "COMMIT") }).toEqual({ exits: 1, committed: true });
  expect(db.calls.some((call) => call.sql.includes("UPDATE") && call.sql.includes("slot_held") && call.params.includes(START))).toBe(true);
});

it("R10 R22 seam: a local check refuses an exit that names another outbox id", async () => {
  const authorized = exitDraft()["payload"] as Record<string, unknown>;
  for (const outbox of [STOP, OTHER_START]) {
    const { store, db } = await open();
    await expect(store.completeCommand(STOP, TOKEN, [exitDraft({ payload: { ...authorized, outbox_id: outbox } })]))
      .rejects.toMatchObject({ name: "InvalidEvent", outbox_id: STOP });
    expect(refused(db), outbox).toEqual(REFUSED);
  }
});

it("R10 R22 seam: a local check refuses an exit written for another task", async () => {
  const { store, db } = await open();
  await expect(store.completeCommand(STOP, TOKEN, [exitDraft({ task_id: OTHER_TASK })]))
    .rejects.toMatchObject({ name: "StaleClaim", goal_id: GOAL, outbox_id: STOP, task_id: TASK });
  expect(refused(db)).toEqual(REFUSED);
});

it("R10 R22 seam: a kill stop command cannot write the exit, whatever the batch says", async () => {
  const { store, db } = await open(`stop_worker:${TASK}:kill`);
  await expect(store.completeCommand(STOP, TOKEN, [exitDraft()]))
    .rejects.toMatchObject({ name: "EntryNotAllowed", goal_id: GOAL, outbox_id: STOP });
  expect(refused(db)).toEqual(REFUSED);
});
