// A failed cancel must abort the blocked goal transaction within 500ms.
// The dedicated client is closed. The transaction that holds the lock stays up.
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

class TxClient {
  readonly calls: Call[] = [];
  ended = 0;
  destroyed = 0;
  readonly connection = {
    stream: {
      destroy: (): void => {
        this.destroyed += 1;
      },
    },
  };

  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined = () => undefined;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string, readonly pid: number) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  async end(): Promise<void> {
    this.ended += 1;
    this.listeners.get("end")?.();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: this.pid }] };
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
    if (sql.includes("goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: TASK }] };
    return { rows: [] };
  }
}

interface GoalTx {
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
}

interface PgStore {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
    opts?: { signal?: AbortSignal },
  ): Promise<unknown>;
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
  return {
    id: TASK, role: "worker", objective: "do the task", scope_globs: ["src/**"],
  };
}

function blockedTask(): { pending: Promise<Rows>; release: () => void } {
  let release: (error?: Error) => void = () => undefined;
  const pending = new Promise<Rows>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
    }, 5000);
    release = (error) => {
      clearTimeout(timer);
      if (error === undefined) resolve([{ goal_id: GOAL }]);
      else reject(error);
    };
  });
  void pending.catch(() => undefined);
  return { pending, release: () => release(new Error("released")) };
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

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : "";
}

async function bind(store: PgStore, lease: (kind: Kind) => Promise<Held>): Promise<void> {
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
  bindPostgres(store, new TxClient("main", 1), {
    tenant_id: "default", data_dir: tmp("r8-cancel"), host_id: "host-a",
  }, undefined, undefined, { lease });
}

async function openLane(
  holder: TxClient,
  waiter: TxClient,
  cancel: (kind: "cancel" | "bypass") => Promise<Held>,
): Promise<{
  store: PgStore;
  releases: ReleaseNote[];
}> {
  const createLeasePool = await importOrFail<
    (clients: readonly TxClient[], hooks?: { spawn?: (dead: TxClient) => Promise<TxClient> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const replacement = new TxClient("replacement", 3);
  const pool = createLeasePool([waiter, holder], { spawn: async () => replacement });
  const releases: ReleaseNote[] = [];
  const general = async (): Promise<Held> => {
    const held = await pool();
    return {
      client: held.client,
      release(reason?: unknown) {
        releases.push({ client: held.client, reason });
        held.release(reason);
      },
    };
  };
  const store = {} as PgStore;
  await bind(store, (kind) => {
    if (kind === "cancel" || kind === "bypass") return cancel(kind);
    return general();
  });
  return { store, releases };
}

async function holdLock(store: PgStore, holder: TxClient): Promise<{ release: () => void; done: Promise<unknown> }> {
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let releaseHold!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const done = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    entered();
    await gate;
    return "held";
  });
  await ready;
  await until(() => holder.calls.some((call) => call.sql === "BEGIN"), "lock holder did not open");
  return { release: releaseHold, done };
}

function armWaiter(waiter: TxClient, blocked: Promise<Rows>, started: () => void): void {
  waiter.handler = (sql) => {
    if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
      started();
      return blocked;
    }
    return undefined;
  };
}

function expectHolderUntouched(holder: TxClient, cancel: TxClient): void {
  expect(holder.ended).toBe(0);
  expect(holder.destroyed).toBe(0);
  expect(holder.calls.some((call) => call.sql.includes("pg_cancel_backend"))).toBe(false);
  expect(cancel.calls.every((call) => call.params[0] === 42)).toBe(true);
}

function expectEvicted(waiter: TxClient, releases: readonly ReleaseNote[]): void {
  expect(waiter.ended).toBeGreaterThan(0);
  expect(waiter.destroyed).toBeGreaterThan(0);
  expect(waiter.calls.some((call) => call.sql === "ROLLBACK")).toBe(false);
  expect(releases.some((note) => note.client === waiter && messageOf(note.reason) === "aborted_evict")).toBe(true);
}

async function runBlocked(
  mode: "throw" | "hang" | "false",
): Promise<void> {
  const holder = new TxClient("holder", 99);
  const waiter = new TxClient("waiter", 42);
  const cancelClient = new TxClient("cancel", 7);
  const blocked = blockedTask();
  let taskStarted = false;
  armWaiter(waiter, blocked.pending, () => {
    taskStarted = true;
  });
  if (mode === "false") {
    cancelClient.handler = (sql, params) => {
      if (sql.includes("pg_cancel_backend")) return [{ cancelled: params[0] === 42 ? false : true }];
      return [];
    };
  }
  const cancel = (kind: "cancel" | "bypass"): Promise<Held> => {
    if (mode === "throw") return Promise.reject(new Error(`cancel ${kind} connect failed`));
    if (mode === "hang") return new Promise(() => undefined);
    return Promise.resolve({ client: cancelClient, release() { return undefined; } });
  };
  const { store, releases } = await openLane(holder, waiter, cancel);
  const lock = await holdLock(store, holder);
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "committed";
  }, { signal: controller.signal });
  await until(() => taskStarted, "blocked task lock did not start");
  const started = performance.now();
  controller.abort();
  try {
    const outcome = await take(pending, 480);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(500);
    expectEvicted(waiter, releases);
    if (mode === "false") {
      expect(cancelClient.calls.some((call) => call.sql.includes("AS cancelled") && call.params[0] === 42)).toBe(true);
    }
    expectHolderUntouched(holder, cancelClient);
    lock.release();
    await expect(lock.done).resolves.toBe("held");
    expect(holder.calls.some((call) => call.sql === "COMMIT")).toBe(true);
    expect(holder.ended).toBe(0);
  } finally {
    lock.release();
    blocked.release();
    void pending.catch(() => undefined);
    void lock.done.catch(() => undefined);
  }
}

it("R8-01 a cancel connect failure evicts the blocked transaction within 500ms", async () => {
  await runBlocked("throw");
});

it("R8-01 an exhausted cancel pool evicts the blocked transaction within 500ms", async () => {
  await runBlocked("hang");
});

it("R8-01 a cancel that returns false evicts the blocked transaction within 500ms", async () => {
  await runBlocked("false");
});

it("R8-01 an already aborted signal does not send the next statement", async () => {
  const holder = new TxClient("holder", 99);
  const waiter = new TxClient("waiter", 42);
  const cancelClient = new TxClient("cancel", 7);
  const blocked = blockedTask();
  let taskQueries = 0;
  armWaiter(waiter, blocked.pending, () => {
    taskQueries += 1;
  });
  const { store } = await openLane(holder, waiter, () => Promise.reject(new Error("cancel unused")));
  const lock = await holdLock(store, holder);
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    controller.abort();
    await tx.upsertTaskProjection(taskBody());
    return "committed";
  }, { signal: controller.signal });
  const started = performance.now();
  try {
    const outcome = await take(pending, 480);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(500);
    expect(taskQueries).toBe(0);
    expect(waiter.calls.some((call) => call.sql.includes("FROM tasks") && call.sql.includes("FOR UPDATE"))).toBe(false);
    expectHolderUntouched(holder, cancelClient);
    lock.release();
    await expect(lock.done).resolves.toBe("held");
  } finally {
    lock.release();
    blocked.release();
    void pending.catch(() => undefined);
    void lock.done.catch(() => undefined);
  }
});
