// Lock waits and the pre-commit lease check must honor cancel and the share fence.
// A lost COMMIT is commit_unknown. A callback error is not rewritten.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface Store {
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: () => Promise<T>,
    opts?: { signal?: { aborted: boolean } } | { aborted: boolean },
  ): Promise<T>;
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

function leaseRow(): Record<string, unknown> {
  return { holder: "h1", epoch: 1, live: true };
}

async function bind(
  store: Store,
  db: MockDb,
  hooks?: { beforeCommit?: () => Promise<void> },
  checkout?: () => MockDb,
): Promise<void> {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: MockDb,
      config: unknown,
      hooks: { beforeCommit?: () => Promise<void> } | undefined,
      listen: undefined,
      lane?: { checkout: () => MockDb },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(
    store,
    db,
    { tenant_id: "default", data_dir: tmp("fence"), host_id: "host-a" },
    hooks,
    undefined,
    checkout === undefined ? undefined : { checkout },
  );
}

function live(db: MockDb): void {
  db.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [leaseRow()];
    return undefined;
  };
}

async function settle(work: Promise<unknown>): Promise<"done" | "blocked"> {
  return Promise.race([
    work.then(() => "done" as const, () => "done" as const),
    new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), 80);
    }),
  ]);
}

it("C2-TX-01b abort while queued behind a goal transaction rejects before the callback", async () => {
  const db = new MockDb();
  live(db);
  const store = {} as Store;
  await bind(store, db);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    entered();
    await gate;
  });
  await waiting;
  let ran = false;
  const controller = new AbortController();
  const second = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    ran = true;
  }, controller.signal);
  controller.abort();
  try {
    const outcome = await settle(second);
    expect(ran).toBe(false);
    expect(outcome).toBe("done");
  } finally {
    release();
    await held.catch(() => undefined);
    await second.catch(() => undefined);
  }
});

it("C2-TX-01b abort during the goal-row lock cancels that wait", async () => {
  const main = new MockDb();
  const lane = new MockDb();
  let finishLock: (error?: Error) => void = () => undefined;
  const blocked = new Promise<Rows>((resolve, reject) => {
    finishLock = (error) => (error === undefined ? resolve([goalRow()]) : reject(error));
  });
  main.handler = (sql) => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 42 }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return blocked;
    if (sql.includes("goal_leases")) return [leaseRow()];
    return undefined;
  };
  lane.handler = (sql, params) => {
    if (sql.includes("pg_cancel_backend")) {
      expect(params[0]).toBe(42);
      finishLock(new Error("canceling statement due to user request"));
      return [{ pg_cancel_backend: true }];
    }
    return [];
  };
  const store = {} as Store;
  await bind(store, main, undefined, () => lane);
  let ran = false;
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    ran = true;
  }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  try {
    const outcome = await settle(pending);
    expect(ran).toBe(false);
    expect(outcome).toBe("done");
    expect(lane.calls.some((call) => call.sql.includes("pg_cancel_backend") && call.params[0] === 42)).toBe(true);
    expect(main.calls.some((call) => call.sql === "COMMIT")).toBe(false);
    expect(main.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  } finally {
    finishLock(new Error("released"));
    await pending.catch(() => undefined);
  }
});

it("C2-TX-01b abort after the goal lock and before the callback rolls back", async () => {
  const db = new MockDb();
  const controller = new AbortController();
  db.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) {
      controller.abort();
      return [goalRow()];
    }
    if (sql.includes("goal_leases")) return [leaseRow()];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  let ran = false;
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    ran = true;
    return "committed";
  }, { signal: controller.signal })).rejects.toMatchObject({ name: "Aborted" });
  expect(ran).toBe(false);
  const text = db.calls.map((call) => call.sql).join("\n");
  expect(text).toContain("ROLLBACK");
  expect(text).not.toContain("COMMIT");
});

it("C2-LEASE-02 the pre-commit lease check holds FOR SHARE until commit", async () => {
  const db = new MockDb();
  live(db);
  let shareSeenInHook = false;
  const store = {} as Store;
  await bind(store, db, {
    beforeCommit: async () => {
      shareSeenInHook = db.calls.some((call) => call.sql.includes("goal_leases") && call.sql.includes("FOR SHARE"));
    },
  });
  await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ok");
  const leaseCalls = db.calls.filter((call) => call.sql.includes("goal_leases"));
  expect(leaseCalls.length).toBeGreaterThanOrEqual(2);
  expect(leaseCalls[0]?.sql.includes("FOR SHARE")).toBe(false);
  expect(leaseCalls[leaseCalls.length - 1]?.sql).toContain("FOR SHARE");
  expect(leaseCalls[leaseCalls.length - 1]?.params).toEqual([GOAL, "default"]);
  const shareAt = db.calls.findIndex((call) => call.sql.includes("goal_leases") && call.sql.includes("FOR SHARE"));
  const commitAt = db.calls.findIndex((call) => call.sql === "COMMIT");
  expect(shareAt).toBeGreaterThan(-1);
  expect(commitAt).toBe(shareAt + 1);
  expect(shareSeenInHook).toBe(false);
});

it("C2-PORT-02 a lost commit is unknown and a callback error stays intact", async () => {
  const lost = new MockDb();
  live(lost);
  const prior = lost.handler;
  lost.handler = (sql, params) => {
    if (sql === "COMMIT") throw new Error("connection reset");
    return prior(sql, params);
  };
  const store = {} as Store;
  await bind(store, lost);
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ok")).rejects.toMatchObject({
    name: "StoreUnavailable",
    commit_unknown: true,
  });
  const commitAt = lost.calls.findIndex((call) => call.sql === "COMMIT");
  expect(commitAt).toBeGreaterThan(-1);
  expect(lost.calls.slice(commitAt + 1).some((call) => call.sql === "ROLLBACK")).toBe(false);
  expect(JSON.stringify(lost.calls)).not.toContain("connection reset");

  const rolled = new MockDb();
  live(rolled);
  const other = {} as Store;
  await bind(other, rolled);
  await expect(other.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    throw new Error("injected before-rename");
  })).rejects.toThrow("injected before-rename");
  const text = rolled.calls.map((call) => call.sql).join("\n");
  expect(text).toContain("ROLLBACK");
  expect(text).not.toContain("COMMIT");
});
