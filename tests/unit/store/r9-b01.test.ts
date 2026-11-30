// R9-01: a pre-COMMIT abort must roll back, an in-flight COMMIT must evict,
// and a connection reused after a clean rollback must get a fresh cancel budget.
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

interface ReleaseNote {
  client: TxClient;
  reason: unknown;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

interface GoalTx {
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
}

interface PgStore {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
    opts?: { signal?: { readonly aborted: boolean } },
  ): Promise<unknown>;
}

class TxClient {
  readonly calls: Call[] = [];
  ended = 0;
  endCalls = 0;
  destroyed = 0;
  open = false;
  locks = 0;
  readonly buffer: string[] = [];
  readonly committed: string[] = [];
  hangEnd = false;
  failCommit = false;
  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined = () => undefined;
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };

  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string, readonly pid: number) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.endCalls += 1;
    if (this.hangEnd) return new Promise(() => undefined);
    this.ended += 1;
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql === "BEGIN" || sql.startsWith("BEGIN")) {
      if (this.open) throw new Error("already in a transaction");
      this.open = true;
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      if (this.failCommit) throw new Error("commit socket closed");
      this.committed.push(...this.buffer);
      this.buffer.splice(0);
      this.locks = 0;
      this.open = false;
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      this.buffer.splice(0);
      this.locks = 0;
      this.open = false;
      return { rows: [] };
    }
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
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
      return { rows: this.buffer.concat(this.committed).map((id) => ({ goal_id: GOAL, id })) };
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

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !(key in value)) return undefined;
  return (value as Record<string, unknown>)[key];
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : "";
}

// True only for the abort check that txOn performs after guardCommit returns:
// either stopped() inside txOn itself, or q() called directly by txOn for COMMIT.
// Earlier checks sit under lockSnap, withGoal, or assertLease and stay false.
function commitWindowSignal(): { readonly aborted: boolean } {
  return {
    get aborted(): boolean {
      const frames = (new Error().stack ?? "").split("\n");
      const caller = frames[3] ?? "";
      const parent = frames[4] ?? "";
      if (/\btxOn\b/.test(caller)) return true;
      return /\.q\b/.test(caller) && /\btxOn\b/.test(parent);
    },
  };
}

function blockedQuery(): { pending: Promise<Rows>; fail(): void } {
  let fail: (error: Error) => void = () => undefined;
  const pending = new Promise<Rows>((_resolve, reject) => {
    fail = reject;
  });
  void pending.catch(() => undefined);
  return {
    pending,
    fail() {
      fail(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
    },
  };
}

async function until(ready: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(label);
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then(() => "committed", (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function openStore(general: TxClient[], cancelClients: TxClient[]): Promise<{
  store: PgStore;
  releases: ReleaseNote[];
  cancelReleases: ReleaseNote[];
  leaseCancel: () => Promise<Held>;
}> {
  const createLeasePool = await importOrFail<
    (clients: readonly TxClient[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const generalPool = createLeasePool(general);
  const cancelPool = createLeasePool(cancelClients);
  const releases: ReleaseNote[] = [];
  const cancelReleases: ReleaseNote[] = [];
  const wrap = (pool: () => Promise<Held>, notes: ReleaseNote[]) => async (): Promise<Held> => {
    const held = await pool();
    return {
      client: held.client,
      release(reason?: unknown) {
        notes.push({ client: held.client, reason });
        held.release(reason);
      },
    };
  };
  const leaseGeneral = wrap(generalPool, releases);
  const leaseCancel = wrap(cancelPool, cancelReleases);
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: TxClient,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, new TxClient("main", 1), {
    tenant_id: "default", data_dir: tmp("r9-b01"), host_id: "host-a",
  }, undefined, undefined, {
    lease: (kind) => (kind === "cancel" || kind === "bypass" ? leaseCancel() : leaseGeneral()),
  });
  return { store, releases, cancelReleases, leaseCancel };
}

it("R9-01 a signal that flips after guardCommit rolls back before COMMIT is sent", async () => {
  const client = new TxClient("pooled", 42);
  const { store } = await openStore([client], []);
  const outcome = await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "wrote";
  }, { signal: commitWindowSignal() }).then(() => "committed", (error: unknown) => error);
  expect({
    name: field(outcome, "name"),
    commit_unknown: field(outcome, "commit_unknown") === true,
    committedSql: client.calls.some((call) => call.sql === "COMMIT"),
    rolledBack: client.calls.some((call) => call.sql === "ROLLBACK"),
    open: client.open,
    locks: client.locks,
    visible: client.committed.length,
    ended: client.ended,
  }).toEqual({
    name: "Aborted",
    commit_unknown: false,
    committedSql: false,
    rolledBack: true,
    open: false,
    locks: 0,
    visible: 0,
    ended: 0,
  });
  const again = await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "second";
  });
  expect(again).toBe("second");
  expect(client.open).toBe(false);
  expect(client.locks).toBe(0);
  expect(client.buffer).toEqual([]);
  expect(client.committed).toEqual([TASK]);
  expect(client.calls.filter((call) => call.sql === "COMMIT")).toHaveLength(1);
});

it("R9-01 an in-flight COMMIT failure evicts the session before commit_unknown", async () => {
  const client = new TxClient("pooled", 42);
  client.failCommit = true;
  const { store, releases } = await openStore([client], []);
  const outcome = await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "wrote";
  }).then(() => "committed", (error: unknown) => error);
  expect({
    name: field(outcome, "name"),
    commit_unknown: field(outcome, "commit_unknown") === true,
    sawCommit: client.calls.some((call) => call.sql === "COMMIT"),
    ended: client.ended,
    destroyed: client.destroyed,
    evicted: releases.some((note) => note.client === client && messageOf(note.reason) === "aborted_evict"),
  }).toEqual({
    name: "StoreUnavailable",
    commit_unknown: true,
    sawCommit: true,
    ended: 1,
    destroyed: 2,
    evicted: true,
  });
});

it("R9-01 two canceled transactions on one client each get a 500ms budget", async () => {
  const client = new TxClient("pooled", 42);
  const cancel = new TxClient("cancel", 7);
  const first = blockedQuery();
  const second = blockedQuery();
  let taskQueries = 0;
  let cancelQueries = 0;
  client.handler = (sql) => {
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      taskQueries += 1;
      return taskQueries === 1 ? first.pending : second.pending;
    }
    return undefined;
  };
  cancel.handler = (sql) => {
    if (!sql.includes("pg_cancel_backend")) return undefined;
    cancelQueries += 1;
    if (cancelQueries === 1) {
      first.fail();
      return [{ cancelled: true }];
    }
    return second.pending;
  };
  const { store } = await openStore([client], [cancel]);
  const firstController = new AbortController();
  const firstRun = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "first";
  }, { signal: firstController.signal });
  await until(() => taskQueries === 1, "first task lock did not start");
  const firstStarted = performance.now();
  firstController.abort();
  const firstOutcome = await take(firstRun, 480);
  expect(firstOutcome).toMatchObject({ name: "Aborted" });
  expect(performance.now() - firstStarted).toBeLessThan(500);
  expect(client.ended).toBe(0);
  expect(client.open).toBe(false);
  expect(client.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  await sleep(450);
  const secondController = new AbortController();
  const secondRun = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "second";
  }, { signal: secondController.signal });
  await until(() => taskQueries === 2, "second task lock did not start");
  const secondStarted = performance.now();
  secondController.abort();
  const secondOutcome = await take(secondRun, 490);
  const elapsed = performance.now() - secondStarted;
  expect(secondOutcome).toMatchObject({ name: "Aborted" });
  expect(elapsed).toBeGreaterThan(300);
  expect(elapsed).toBeLessThan(500);
  void second.pending.catch(() => undefined);
});

it("R9-01 a hung client.end during eviction still finishes inside the cancel budget", async () => {
  const client = new TxClient("pooled", 42);
  client.hangEnd = true;
  const cancel = new TxClient("cancel", 7);
  const blocked = blockedQuery();
  let started = false;
  client.handler = (sql) => {
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      started = true;
      return blocked.pending;
    }
    return undefined;
  };
  cancel.handler = (sql) => (sql.includes("pg_cancel_backend") ? [{ cancelled: false }] : undefined);
  const { store } = await openStore([client], [cancel]);
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "blocked";
  }, { signal: controller.signal });
  await until(() => started, "blocked task lock did not start");
  const mark = performance.now();
  controller.abort();
  const outcome = await take(pending, 500);
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(performance.now() - mark).toBeLessThan(500);
  expect(client.endCalls).toBeGreaterThan(0);
  expect(client.destroyed).toBeGreaterThan(0);
  expect(client.calls.some((call) => call.sql === "ROLLBACK")).toBe(false);
});

it("R9-01 a cancel query that times out is evicted instead of returned to the pool", async () => {
  const client = new TxClient("pooled", 42);
  const cancel = new TxClient("cancel", 7);
  const blocked = blockedQuery();
  let started = false;
  client.handler = (sql) => {
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      started = true;
      return blocked.pending;
    }
    return undefined;
  };
  cancel.handler = (sql) => (sql.includes("pg_cancel_backend") ? blocked.pending : undefined);
  const { store, cancelReleases, leaseCancel } = await openStore([client], [cancel]);
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "blocked";
  }, { signal: controller.signal });
  await until(() => started, "blocked task lock did not start");
  const mark = performance.now();
  controller.abort();
  const outcome = await take(pending, 490);
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(performance.now() - mark).toBeLessThan(500);
  expect(cancel.endCalls).toBeGreaterThan(0);
  expect(cancel.destroyed).toBeGreaterThan(0);
  expect(cancelReleases.some((note) => note.client === cancel && messageOf(note.reason) === "cancel_timeout_evict")).toBe(true);
  const reused = await Promise.race([
    leaseCancel().then(() => "reused", () => "unavailable"),
    sleep(40).then(() => "wait"),
  ]);
  expect(reused).toBe("unavailable");
});

it("R9-01 a cancel query that throws is evicted instead of returned to the pool", async () => {
  const client = new TxClient("pooled", 42);
  const cancel = new TxClient("cancel", 7);
  const blocked = blockedQuery();
  let started = false;
  client.handler = (sql) => {
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      started = true;
      return blocked.pending;
    }
    return undefined;
  };
  cancel.handler = () => {
    throw new Error("cancel query failed");
  };
  const { store, cancelReleases } = await openStore([client], [cancel]);
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "blocked";
  }, { signal: controller.signal });
  await until(() => started, "blocked task lock did not start");
  controller.abort();
  const outcome = await take(pending, 490);
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(cancel.destroyed).toBeGreaterThan(0);
  expect(cancelReleases.some((note) => note.client === cancel && messageOf(note.reason) === "cancel_timeout_evict")).toBe(true);
  void pending.catch(() => undefined);
});
