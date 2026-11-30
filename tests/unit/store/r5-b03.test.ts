// In-flight goal work must not outlive rollback, and the lease is checked beside COMMIT.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000C2";

interface Call {
  sql: string;
}

class Client {
  readonly calls: Call[] = [];
  handler: (sql: string) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql });
    const custom = this.handler(sql);
    return { rows: custom ?? [] };
  }
}

interface Store {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: {
      appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
    }) => Promise<unknown>,
    opts?: { signal?: { aborted: boolean } },
  ): Promise<unknown>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, state: "classify", last_hash: "ab".repeat(32), last_seq: 1,
    kill_requested: false, spent: {}, budget: {},
  };
}

function draft(idem: string): Record<string, unknown> {
  return {
    type: "task.created", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE, idem_key: idem,
    payload: {
      task_id: TASK, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "do the task", scope_globs: ["src/**"], attempt: 1, retry_of: null,
      workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

async function bind(store: Store, db: Client, hooks?: { beforeCommit?: () => void; afterSeqAllocated?: () => Promise<void> | void }): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Client, config: unknown, hooks: typeof hooks, listen: undefined) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r5-tx"), host_id: "host-a" }, hooks, undefined);
}

function arm(db: Client, live: () => boolean): void {
  db.handler = (sql) => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 4 }];
    if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: live() }];
    return undefined;
  };
}

it("R5-03 a write parked after sequence allocation does not query once the goal transaction rolls back", async () => {
  const db = new Client();
  arm(db, () => true);
  let release = (): void => undefined;
  let parked = false;
  const store = {} as Store;
  await bind(store, db, {
    afterSeqAllocated: () => {
      if (parked) throw new Error("sibling failed");
      parked = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    },
  });
  const pending = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await Promise.all([
      tx.appendEvents([draft("note-1")]),
      tx.appendEvents([draft("note-2")]),
    ]);
  });
  void pending.catch(() => undefined);
  const start = Date.now();
  while (!parked && Date.now() - start < 1000) {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  expect(parked).toBe(true);
  await new Promise((resolve) => {
    setTimeout(resolve, 30);
  });
  const business = (): number => db.calls.filter((call) => call.sql !== "ROLLBACK" && call.sql !== "COMMIT").length;
  const before = business();
  release();
  await pending.catch(() => undefined);
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  expect(business()).toBe(before);
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events"))).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R5-03 a lease revoked after the commit hook prevents COMMIT", async () => {
  const db = new Client();
  let revoked = false;
  arm(db, () => !revoked);
  const store = {} as Store;
  await bind(store, db, {
    beforeCommit() {
      revoked = true;
    },
  });
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran")).rejects.toMatchObject({
    name: "LeaseLost",
  });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R5-03 an abort raised after the commit hook prevents COMMIT", async () => {
  const db = new Client();
  arm(db, () => true);
  const signal = { aborted: false };
  const store = {} as Store;
  await bind(store, db, {
    beforeCommit() {
      signal.aborted = true;
    },
  });
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran", { signal })).rejects.toMatchObject({
    name: "Aborted",
  });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});
