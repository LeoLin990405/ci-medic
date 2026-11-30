// Stop and cancel need their own connections, and a goal lock must not start after abort.
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000C2";
const TOKEN = "t".repeat(16);

interface Call {
  sql: string;
  params: readonly unknown[];
}

class Client {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | Promise<Record<string, unknown>[] | undefined> | undefined = () => undefined;

  constructor(readonly name: string) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    return { rows: [] };
  }
}

interface Held {
  client: Client;
  release(): void;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

function leaseOf(groups: Record<Kind, Client[]>): (kind: Kind) => Promise<Held> {
  const free: Record<Kind, Client[]> = {
    general: [...groups.general],
    bypass: [...groups.bypass],
    stop: [...groups.stop],
    cancel: [...groups.cancel],
  };
  const waiters: Record<Kind, Array<(client: Client) => void>> = {
    general: [], bypass: [], stop: [], cancel: [],
  };
  return (kind) => new Promise((resolve) => {
    const give = (client: Client): void => {
      let released = false;
      resolve({
        client,
        release() {
          if (released) return;
          released = true;
          const waiter = waiters[kind].shift();
          if (waiter !== undefined) waiter(client);
          else free[kind].push(client);
        },
      });
    };
    const next = free[kind].pop();
    if (next !== undefined) give(next);
    else waiters[kind].push(give);
  });
}

interface Store {
  revokeLease(goalId: string, holder: string, epoch: number): Promise<{ epoch: number }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown[]>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: () => Promise<unknown>, opts?: { signal?: { aborted: boolean } }): Promise<unknown>;
  assertCommandLive(outboxId: string, token: string, opts?: { lock?: boolean }): Promise<unknown>;
  noteDelivery(goalId: string, lease: { holder: string; epoch: number }, consumer: string, seq: number): Promise<{ count: number }>;
}

async function bind(store: Store, db: Client, lease?: (kind: Kind) => Promise<Held>): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Client, config: unknown, hooks: undefined, listen: undefined, lane?: { lease: (kind: Kind) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r4-lane"), host_id: "host-a" }, undefined, undefined, lease === undefined ? undefined : { lease });
}

function goalRow(): Record<string, unknown> {
  return { id: GOAL, state: "classify", last_hash: "ab".repeat(32), last_seq: 1, kill_requested: false, spent: {}, budget: {} };
}

function settle(work: Promise<unknown>, ms = 80): Promise<"done" | "blocked"> {
  return Promise.race([
    work.then(() => "done" as const, () => "done" as const),
    new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), ms);
    }),
  ]);
}

it("R4-03 blocked revokes do not starve stop claims or cancellation", async () => {
  const hang: Array<(rows: Record<string, unknown>[]) => void> = [];
  const block = (sql: string): Promise<Record<string, unknown>[]> | undefined => {
    if (sql.includes("UPDATE goal_leases") || (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql))) {
      return new Promise((resolve) => {
        hang.push(resolve);
      });
    }
    return undefined;
  };
  const bypass = [0, 1, 2].map((index) => new Client(`b${index}`));
  const general = [new Client("g0")];
  const stop = [new Client("stop")];
  const cancel = [new Client("cancel")];
  for (const client of [...bypass, ...general, ...stop, ...cancel]) {
    client.handler = (sql) => {
      if (sql.includes("pg_backend_pid")) return [{ pid: 11 }];
      return block(sql);
    };
  }
  const store = {} as Store;
  await bind(store, new Client("main"), leaseOf({ general, bypass, stop, cancel }));
  const revokes = [0, 1, 2].map(() => store.revokeLease(GOAL, "h1", 1));
  const started = await settle(Promise.all(revokes.map((work) => work.then(() => undefined, () => undefined))), 40);
  expect(started).toBe("blocked");
  const claimed = store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  const controller = new AbortController();
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran", { signal: controller.signal });
  void pending.catch(() => undefined);
  const sawLock = await settle(Promise.resolve().then(async () => {
    const start = Date.now();
    while (Date.now() - start < 80) {
      if (general[0]?.calls.some((call) => /FOR (?:NO KEY )?UPDATE/.test(call.sql))) return "done" as const;
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    return "blocked" as const;
  }));
  expect(sawLock).toBe("done");
  controller.abort();
  const sawCancel = await settle(Promise.resolve().then(async () => {
    const start = Date.now();
    while (Date.now() - start < 80) {
      if (cancel[0]?.calls.some((call) => call.sql.includes("pg_cancel_backend"))) return "done" as const;
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
    }
    return "blocked" as const;
  }));
  try {
    expect(await settle(claimed)).toBe("done");
    expect(sawCancel).toBe("done");
    expect(bypass.some((client) => client.calls.some((call) => call.sql.includes("pg_cancel_backend")))).toBe(false);
    expect(stop[0]?.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(true);
  } finally {
    for (const release of hang) release([]);
    await Promise.allSettled([pending, claimed, ...revokes]);
  }
});

it("R4-03 operational clients set statement and idle transaction timeouts", async () => {
  const applySessionSettings = await importOrFail<(client: Client, config: unknown) => Promise<void>>(
    "src/infra/store/postgres/engine.ts",
    "applySessionSettings",
  );
  const db = new Client("settings");
  await applySessionSettings(db, { application_name: "cimedic-host" });
  const text = db.calls.map((call) => `${call.sql} ${call.params.join(",")}`).join("\n");
  expect(text).toContain("statement_timeout");
  expect(text).toContain("5000");
  expect(text).toContain("idle_in_transaction_session_timeout");
  expect(text).toContain("10000");
  const source = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  expect(source).toContain('kind === "stop"');
  expect(source).toContain('kind === "cancel"');
});

it("R4-03 an aborted goal transaction does not take the row lock", async () => {
  const db = new Client("goal");
  const signal: { aborted: boolean } = { aborted: false };
  db.handler = (sql) => {
    if (sql.includes("pg_backend_pid")) {
      signal.aborted = true;
      return [{ pid: 7 }];
    }
    if (sql.includes("FROM goals")) return [goalRow()];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db, () => Promise.resolve({ client: db, release() { return undefined; } }));
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran", { signal })).rejects.toMatchObject({
    name: "Aborted",
  });
  expect(db.calls.some((call) => call.sql.includes("FOR UPDATE"))).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R4-03 a locked liveness check shares the goal row", async () => {
  const db = new Client("live");
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals")) return [goalRow()];
    if (sql.includes("JOIN goals")) return [{ claim_token: TOKEN, fresh: true, kill_requested: false, goal_state: "classify", goal_id: GOAL, task_id: "task-1" }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  await store.assertCommandLive(OUTBOX, TOKEN, { lock: true });
  const lock = db.calls.find((call) => call.sql.includes("FROM goals") && call.sql.includes("goals"));
  expect(lock?.sql ?? "").toContain("FOR SHARE");
  expect(lock?.sql ?? "").not.toContain("FOR UPDATE");
});

it("R4-03 a revoked lease cannot commit a delivery", async () => {
  const db = new Client("delivery");
  db.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("FOR SHARE")) return [];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("INSERT INTO event_deliveries")) return [{ count: 4 }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  await expect(store.noteDelivery(GOAL, { holder: "h1", epoch: 1 }, "watch", 1)).rejects.toMatchObject({ name: "LeaseLost" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R4-03 a connection borrow gives up after five seconds", async () => {
  vi.useFakeTimers();
  try {
    const store = {} as Store;
    await bind(store, new Client("wait"), () => new Promise<Held>(() => undefined));
    const pending = store.revokeLease(GOAL, "h1", 1).then(() => "ok", (error: { name?: string }) => error.name ?? "error");
    await vi.advanceTimersByTimeAsync(5000);
    expect(await Promise.race([pending, Promise.resolve("still-waiting")])).toBe("StoreUnavailable");
  } finally {
    vi.useRealTimers();
  }
});
