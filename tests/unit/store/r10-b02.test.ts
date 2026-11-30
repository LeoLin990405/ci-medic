// R10-02: every way a transaction is cancelled funnels into one rollback. That
// rollback has a deadline, and only a ROLLBACK the server confirmed lets the
// session go back to the pool. A rejection, a hang past the deadline, or an
// already spent budget evicts the session. A callback that throws an error
// shaped like commit_unknown before COMMIT is still rolled back, because this
// transaction never sent COMMIT.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

interface Held {
  client: TxClient;
  release(reason?: unknown): void;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

interface GoalTx {
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
}

interface PgStore {
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T>;
}

interface Hooks {
  beforeCommit?: () => void | Promise<void>;
}

/** One pooled session. It tracks the transaction the server would still hold. */
class TxClient {
  readonly calls: Call[] = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  endCalls = 0;
  destroyed = 0;
  rolledBack = 0;
  committed = 0;
  open = false;
  locks = 0;
  hangRollback = false;
  failRollback = false;
  private buffer: string[] = [];
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string, readonly pid: number) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.endCalls += 1;
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.startsWith("BEGIN")) {
      if (this.open) throw new Error("already in a transaction");
      this.open = true;
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      this.committed += 1;
      this.buffer = [];
      this.locks = 0;
      this.open = false;
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      if (this.hangRollback) return new Promise(() => undefined);
      if (this.failRollback) throw Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
      this.rolledBack += 1;
      this.buffer = [];
      this.locks = 0;
      this.open = false;
      return { rows: [] };
    }
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: this.pid }] };
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) {
      this.locks += 1;
      return { rows: [goalRow()] };
    }
    if (sql.includes("goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("INSERT INTO tasks")) {
      this.buffer.push(TASK);
      return { rows: [{ id: TASK }] };
    }
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      return { rows: this.buffer.map((id) => ({ goal_id: GOAL, id })) };
    }
    if (sql.includes("RETURNING")) return { rows: [{ id: TASK }] };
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

function taskBody(): Record<string, unknown> {
  return { id: TASK, role: "worker", objective: "do the task", scope_globs: ["src/**"] };
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : "";
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

/** Resolves with the settled outcome, or with "slow" once `ms` has passed. */
async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then(() => "returned", (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

interface Pool {
  store: PgStore;
  client: TxClient;
  /** Every release of the general session, with the reason the pool was given. */
  releases: unknown[];
  lease(): Promise<{ client: TxClient; release(reason?: unknown): void }>;
}

async function open(client: TxClient, cancel: TxClient, hooks?: Hooks): Promise<Pool> {
  const createLeasePool = await importOrFail<
    (clients: readonly TxClient[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: TxClient,
      config: unknown,
      hooks: Hooks | undefined,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const releases: unknown[] = [];
  const general = createLeasePool([client]);
  const other = createLeasePool([cancel]);
  const watch = (lease: () => Promise<Held>): (() => Promise<Held>) => async () => {
    const held = await lease();
    return {
      client: held.client,
      release(reason?: unknown) {
        if (held.client === client) releases.push(reason);
        held.release(reason);
      },
    };
  };
  const leaseGeneral = watch(general);
  const leaseOther = watch(other);
  const store = {} as PgStore;
  bindPostgres(store, new TxClient("main", 1), {
    tenant_id: "default", data_dir: tmp("r10-b02"), host_id: "host-a",
  }, hooks, undefined, {
    lease: (kind) => (kind === "general" ? leaseGeneral() : leaseOther()),
  });
  return { store, client, releases, lease: general };
}

const LEASE = { holder: "h1", epoch: 1 };

for (const where of ["body", "beforeCommit"] as const) {
  it(`R10-02 an abort in the transaction ${where} bounds a hung ROLLBACK and evicts the session`, async () => {
    const client = new TxClient("pooled", 42);
    client.hangRollback = true;
    const controller = new AbortController();
    const hooks: Hooks = {};
    if (where === "beforeCommit") {
      hooks.beforeCommit = async () => {
        controller.abort();
      };
    }
    const pool = await open(client, new TxClient("cancel", 7), hooks);
    const started = performance.now();
    const pending = pool.store.withGoalTx(GOAL, LEASE, async (tx) => {
      await tx.upsertTaskProjection(taskBody());
      if (where === "body") controller.abort();
      return "wrote";
    }, { signal: controller.signal });
    void pending.catch(() => undefined);
    const outcome = await take(pending, 1500);
    const elapsed = performance.now() - started;
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(field(outcome, "commit_unknown")).toBeUndefined();
    expect(elapsed).toBeLessThan(500);
    expect(client.calls.some((call) => call.sql === "COMMIT")).toBe(false);
    expect(client.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
    expect(client.destroyed).toBeGreaterThan(0);
    expect(client.endCalls).toBeGreaterThan(0);
    expect(pool.releases.map(messageOf)).toEqual(["aborted_evict"]);
  });
}

it("R10-02 a rejected ROLLBACK evicts the session instead of returning it to the pool", async () => {
  const client = new TxClient("pooled", 42);
  client.failRollback = true;
  const pool = await open(client, new TxClient("cancel", 7));
  const boom = new Error("caller failed");
  const outcome = await pool.store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    throw boom;
  }).then(() => "returned", (error: unknown) => error);
  expect(outcome).toBe(boom);
  expect(client.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(client.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(pool.releases.map(messageOf)).toEqual(["aborted_evict"]);
  expect(client.destroyed).toBeGreaterThan(0);
  // The pool has one session and no way to spawn another.
  await expect(pool.lease()).rejects.toMatchObject({ name: "StoreUnavailable" });
});

it("R10-02 a confirmed ROLLBACK hands the session back without eviction", async () => {
  const client = new TxClient("pooled", 42);
  const pool = await open(client, new TxClient("cancel", 7));
  const boom = new Error("caller failed");
  const outcome = await pool.store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    throw boom;
  }).then(() => "returned", (error: unknown) => error);
  expect(outcome).toBe(boom);
  expect(client.rolledBack).toBe(1);
  expect(client.open).toBe(false);
  expect(client.locks).toBe(0);
  expect(client.destroyed).toBe(0);
  expect(pool.releases).toEqual([boom]);
  const again = await pool.lease();
  expect(again.client).toBe(client);
  again.release();
  await pool.store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
  });
  expect(client.committed).toBe(1);
});

for (const rollback of ["confirmed", "rejected"] as const) {
  it(`R10-02 a callback's commit_unknown error before COMMIT is rolled back (${rollback} ROLLBACK)`, async () => {
    const client = new TxClient("pooled", 42);
    client.failRollback = rollback === "rejected";
    const pool = await open(client, new TxClient("cancel", 7));
    const StoreUnavailable = await importOrFail<new (data?: { commit_unknown?: boolean }) => Error>(
      "src/infra/store/errors.ts",
      "StoreUnavailable",
    );
    const forged = new StoreUnavailable({ commit_unknown: true });
    const outcome = await pool.store.withGoalTx(GOAL, LEASE, async (tx) => {
      await tx.upsertTaskProjection(taskBody());
      throw forged;
    }).then(() => "returned", (error: unknown) => error);
    expect(outcome).toBe(forged);
    expect(client.calls.some((call) => call.sql === "COMMIT")).toBe(false);
    expect(client.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
    if (rollback === "confirmed") {
      expect(client.rolledBack).toBe(1);
      expect(client.open).toBe(false);
      expect(client.locks).toBe(0);
      expect(client.destroyed).toBe(0);
      expect(pool.releases).toEqual([forged]);
    } else {
      expect(pool.releases.map(messageOf)).toEqual(["aborted_evict"]);
      expect(client.destroyed).toBeGreaterThan(0);
    }
  });
}
