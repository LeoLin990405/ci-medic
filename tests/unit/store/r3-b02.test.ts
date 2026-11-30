// appendCommandEvents may write only for a fresh running claim_token.
// last_claim_token stays a fail/complete replay key and must not append.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const HASH = "ab".repeat(32);
const TOKEN = "tok";
const CAUSE = "e_01JD00000000000000000000E1";
const TREE = "a".repeat(40);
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
    return { rows: [] };
  }
}

interface Store {
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown[]>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 4, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function commandRow(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: "start", payload: { task_id: TASK }, fingerprint: "fp",
    rearm_count: 0, fresh: true,
    ...extra,
  };
}

async function bind(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r3-append"), host_id: "host-a" });
  return store;
}

function progress(): Record<string, unknown> {
  return {
    type: "worker.progress", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `worker.progress:${OUTBOX}:1`,
    payload: { task_id: TASK, outbox_id: OUTBOX, sample_seq: 1, tree_hash: TREE, changed_files: 1 },
  };
}

async function expectStale(extra: Record<string, unknown>): Promise<void> {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [commandRow(extra)];
    return undefined;
  };
  const store = await bind(db);
  const head = db.calls.length;
  await expect(store.appendCommandEvents(OUTBOX, TOKEN, [progress()])).rejects.toMatchObject({ name: "StaleClaim" });
  const rest = db.calls.slice(head);
  expect(rest.some((call) => call.sql.includes("INSERT INTO events"))).toBe(false);
  expect(rest.some((call) => call.sql.includes("SET last_seq"))).toBe(false);
  expect(rest.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(rest.some((call) => call.sql === "ROLLBACK")).toBe(true);
}

it("R3-02 an expired running token appends nothing", async () => {
  await expectStale({ fresh: false, state: "running", claim_token: TOKEN });
});

it("R3-02 a retried pending token appends nothing", async () => {
  await expectStale({ state: "pending", claim_token: null, fresh: false, last_claim_token: TOKEN });
});

it("R3-02 a completed token appends nothing", async () => {
  await expectStale({
    state: "done", claim_token: null, fresh: false, last_claim_token: TOKEN, last_outcome: "complete",
  });
});
