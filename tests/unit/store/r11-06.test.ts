// R11-06: last_params_sha256 is a domain-separated digest over the canonical
// RAW params, so key order does not matter but a real secret and a literal
// "[REDACTED]" never collide. And the store's own 4th-claim auto-reclaim must
// not leave a replay token behind: a later caller holding an old token gets
// stale_claim, never a false replayed:true for a command it never committed.
import { expect, it } from "vitest";
import { newTask, receivedDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const LAST_EVENT = "e_01JD00000000000000000000E9";
const TOKEN = "tok";
const NOW = "2026-11-28T00:00:00.000Z";
const HASH = "ab".repeat(32);
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];

interface Call {
  sql: string;
  params: readonly unknown[];
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

interface FailStore {
  failCommand(
    outboxId: string,
    token: string,
    failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } },
  ): Promise<{ ok: boolean; state?: string; replayed?: boolean; reason?: string }>;
}

/** A live start_worker claim that records what the retry mark writes. */
class MarkDb {
  readonly calls: Call[] = [];
  state: "running" | "pending" = "running";
  lastOutcome: string | null = null;
  lastDigest: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return {
        rows: [{
          id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
          claim_token: this.state === "pending" ? null : TOKEN, attempts: 1, slot_held: true,
          spawn_intent_at: null, spawn_host: null, last_error: null, error_code: null,
          last_outcome: this.lastOutcome, last_params_sha256: this.lastDigest,
          last_claim_token: this.state === "pending" ? TOKEN : null,
          idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0,
          fresh: this.state === "running",
        }],
      };
    }
    if (sql.includes("last_outcome = 'fail'") && sql.includes("claim_token = NULL")) {
      this.state = "pending";
      this.lastOutcome = "fail";
      this.lastDigest = String(params[3]);
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: NOW }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }
}

const SECRET11 = "s3cret-r11-params";

async function openMark(db: MarkDb): Promise<FailStore> {
  const bindPostgres = await importOrFail<(store: FailStore, client: MarkDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as FailStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r11-06-mark"), host_id: "host-a", known_secrets: [SECRET11] });
  return store;
}

it("R11-06 postgres: the raw digest is canonical in key order, and a literal [REDACTED] is a different call", async () => {
  const db = new MarkDb();
  const store = await openMark(db);
  expect(await store.failCommand(OUTBOX, TOKEN, { retry_in_ms: 10, error: `fail ${SECRET11}` })).toEqual({ ok: true, state: "pending" });
  expect(JSON.stringify(db.calls)).not.toContain(SECRET11);
  // R13-06: an unkeyed retry that carries a secret is not a replay, even when
  // the raw object key order is the only difference.
  expect(await store.failCommand(OUTBOX, TOKEN, { error: `fail ${SECRET11}`, retry_in_ms: 10 })).toEqual({ ok: false, reason: "stale_claim" });
  // The literal redacted form is a different raw call, never a replay of the secret one.
  expect(await store.failCommand(OUTBOX, TOKEN, { retry_in_ms: 10, error: "fail [REDACTED:known_secret]" })).toEqual({ ok: false, reason: "stale_claim" });
  expect(await store.failCommand(OUTBOX, TOKEN, { retry_in_ms: 11, error: `fail ${SECRET11}` })).toEqual({ ok: false, reason: "stale_claim" });
});

/**
 * A command whose 4th claim expired. The reap marks it dead through
 * SQL_MARK_DEAD_REAP; the stub applies exactly the columns that statement
 * writes, so the test sees whether the tokens survive the auto-reclaim.
 */
class ReapDb {
  readonly calls: Call[] = [];
  state: "running" | "dead" = "running";
  claimToken: string | null = TOKEN;
  lastClaimToken: string | null = null;
  lastOutcome: string | null = null;
  lastDigest: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT DISTINCT goal_id FROM outbox")) {
      return { rows: this.state === "running" ? [{ goal_id: GOAL }] : [] };
    }
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FOR UPDATE NOWAIT")) return { rows: [{ id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("claim_open")) {
      return {
        rows: this.state === "running" ? [{
          id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", attempts: 4, state: "running",
          spawn_intent_at: null, slot_held: true, last_error: "claims exhausted",
          idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0,
          error_code: null, claim_open: false,
        }] : [],
      };
    }
    if (sql.includes("UPDATE outbox") && sql.includes("attempts >= 4")) {
      this.state = "dead";
      this.lastOutcome = "fail";
      this.lastDigest = String(params[3]);
      if (sql.includes("claim_token = NULL")) {
        this.claimToken = null;
        this.lastClaimToken = null;
      }
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
    if (sql.includes("FROM outbox WHERE goal_id = $1") && sql.includes("FOR UPDATE")) {
      return {
        rows: [this.commandRow(), {
          id: "o_01JD00000000000000000000B2", goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "pending",
          claim_token: null, attempts: 0, slot_held: false, spawn_intent_at: null, spawn_host: null,
          last_error: null, error_code: null, last_outcome: null, last_params_sha256: null, last_claim_token: null,
          idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
          fingerprint: "fp2", rearm_count: 0, fresh: false,
        }],
      };
    }
    if (sql.includes("SELECT id FROM events") && sql.includes("goal_seq = 1")) return { rows: [{ id: CAUSE }] };
    if (sql.includes("SELECT id FROM events")) return { rows: [{ id: LAST_EVENT }] };
    if (sql.includes("FROM events WHERE goal_id = $1 AND idem_key")) return { rows: [] };
    if (sql.includes("SELECT 1 FROM events")) return { rows: [] };
    if (sql.includes("count(*)")) return { rows: [{ n: 0 }] };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: NOW }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }

  private commandRow(): Record<string, unknown> {
    return {
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
      claim_token: this.claimToken, attempts: 4, slot_held: true, spawn_intent_at: null, spawn_host: null,
      last_error: "claims exhausted", error_code: this.state === "dead" ? "claims_exhausted" : null,
      last_outcome: this.lastOutcome, last_params_sha256: this.lastDigest, last_claim_token: this.lastClaimToken,
      idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0,
      fresh: false,
    };
  }
}

interface ReapStore extends FailStore {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown[]>;
}

it("R11-06 postgres: after the 4th-claim auto-reclaim an old token gets stale_claim, not a false replay", async () => {
  const db = new ReapDb();
  const bindPostgres = await importOrFail<(store: ReapStore, client: ReapDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as ReapStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r11-06-reap"), host_id: "host-a" });
  // The reap runs ahead of the next claim and marks the exhausted command dead.
  await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  expect(db.state).toBe("dead");
  expect(db.calls.some((call) => call.sql.includes("UPDATE outbox") && call.sql.includes("attempts >= 4"))).toBe(true);
  // The store wrote the dead letter itself; the old claimant never committed this failure.
  const outcome = await store.failCommand(OUTBOX, TOKEN, { dead: { error_code: "claims_exhausted", error: "claims exhausted" } });
  expect(outcome).toEqual({ ok: false, reason: "stale_claim" });
});

// ---------- fake ----------

interface FakeStore extends FailStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
    upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
  }) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; claim_token: string }>>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
}

it("R11-06 fake: after the 4th-claim auto-reclaim an old token gets stale_claim, not a false replay", async () => {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  let ms = Date.parse(NOW);
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => ms } });
  await store.start();
  try {
    const created = await store.createGoal({ draft: receivedDraft({ externalRef: "r11-06" }) }, { max_active: 8 });
    const goalId = String(created.goal["goal_id"]);
    const cause = String(created.events[0]?.["id"]);
    const granted = await store.acquireLease(goalId, "h1", 60_000);
    if (granted === null) throw new Error("lease missing");
    const task = newTask();
    await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, async (tx) => {
      await tx.appendEvents([taskCreatedDraft(task, cause)]);
      await tx.upsertTaskProjection({
        id: task, goal_id: goalId, role: "worker", step_id: null, plan_version: 0, executor: "mock",
        objective: "fix the off-by-one", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null, result: null, failure: null,
      });
      await tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` });
    });
    const query = { holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 };
    const [first] = await store.claimCommands(query);
    if (first === undefined) throw new Error("claim missing");
    let token = first.claim_token;
    // Claims 2..4, each left to expire without a caller failure.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      ms += 60_001;
      const [next] = await store.claimCommands(query);
      if (next === undefined) throw new Error("reclaim missing");
      token = next.claim_token;
    }
    // The 4th claim expires; the next claim auto-reclaims the command to dead.
    ms += 60_001;
    await store.claimCommands(query);
    expect((await store.getCommand(first.outbox_id))?.["state"]).toBe("dead");
    const outcome = await store.failCommand(first.outbox_id, token, { dead: { error_code: "claims_exhausted", error: "claims exhausted" } });
    expect(outcome).toEqual({ ok: false, reason: "stale_claim" });
  } finally {
    await store.dispose();
  }
});
