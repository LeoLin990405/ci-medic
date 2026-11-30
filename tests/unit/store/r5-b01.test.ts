// A stop claim must not wait on the startup bulkhead or on a row lock held for reap.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL_A = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX_B = "o_01JD00000000000000000000C3";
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
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; goal_id: string; kind: string }>>;
  assertCommandLive(outboxId: string, token: string): Promise<{ live: boolean }>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
}

async function bind(store: Store, db: Client, lease: (kind: Kind) => Promise<Held>): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Client, config: unknown, hooks: undefined, listen: undefined, lane: { lease: (kind: Kind) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r5-stop"), host_id: "host-a" }, undefined, undefined, { lease });
}

function settle(work: Promise<unknown>, ms: number): Promise<"done" | "blocked"> {
  return Promise.race([
    work.then(() => "done" as const, () => "done" as const),
    new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), ms);
    }),
  ]);
}

function stopClaimRow(): Record<string, unknown> {
  return {
    id: OUTBOX_B,
    goal_id: GOAL_B,
    kind: "stop_worker",
    task_id: TASK,
    attempts: 0,
    slot_held: false,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    idem_key: `stop_worker:${TASK}`,
    rearm_count: 0,
    spawn_intent_at: null,
    spawn_host: null,
    kill_requested: false,
  };
}

function ownedStop(): Record<string, unknown> {
  return {
    id: OUTBOX_B,
    goal_id: GOAL_B,
    task_id: TASK,
    kind: "stop_worker",
    state: "running",
    claim_token: TOKEN,
    attempts: 1,
    slot_held: false,
    spawn_intent_at: null,
    spawn_host: null,
    last_error: null,
    error_code: null,
    last_outcome: null,
    last_params_sha256: null,
    last_claim_token: null,
    idem_key: `stop_worker:${TASK}`,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    fingerprint: "fp",
    rearm_count: 0,
    fresh: true,
  };
}

interface Gates {
  hold(sql: string): Promise<Record<string, unknown>[]> | undefined;
  release(): void;
}

function gates(): Gates {
  let open = true;
  const pending: Array<(rows: Record<string, unknown>[]) => void> = [];
  return {
    hold(sql: string): Promise<Record<string, unknown>[]> | undefined {
      const blocking = sql.includes("pg_advisory_xact_lock") || sql.includes("AS claim_open");
      if (!open || !blocking) return undefined;
      return new Promise((resolve) => {
        pending.push(resolve);
      });
    },
    release(): void {
      open = false;
      for (const resolve of pending.splice(0)) resolve([]);
    },
  };
}

function goalRow(id: string): Record<string, unknown> {
  return {
    id,
    state: "classify",
    last_hash: "ab".repeat(32),
    last_seq: 1,
    kill_requested: false,
    spent: {},
    budget: {},
  };
}

function answer(sql: string, held: Gates): Record<string, unknown>[] | Promise<Record<string, unknown>[] | undefined> | undefined {
  const blocked = held.hold(sql);
  if (blocked !== undefined) return blocked;
  if (sql.includes("pg_backend_pid")) return [{ pid: 11 }];
  if (sql.includes("DISTINCT goal_id FROM outbox")) return [{ goal_id: GOAL_A }];
  if (sql.includes("FOR UPDATE NOWAIT")) return [{ id: GOAL_A }];
  if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow(GOAL_A)];
  if (sql.includes("SKIP LOCKED")) return [stopClaimRow()];
  if (sql.includes("SET state = 'running'")) return [];
  if (sql.includes("AS fresh") && sql.includes("JOIN goals")) {
    return [{
      claim_token: TOKEN,
      state: "running",
      goal_id: GOAL_B,
      task_id: TASK,
      fresh: true,
      kill_requested: false,
      goal_state: "classify",
    }];
  }
  if (sql.includes("FOR UPDATE") && sql.includes("claim_token")) return [ownedStop()];
  if (sql.includes("SET state = 'done'")) return [{ id: OUTBOX_B }];
  return [];
}

it("R5-01 stop claim, liveness, and empty completion finish while other connections hold the bulkhead and an exhausted row", async () => {
  const held = gates();
  const bulkhead = new Client("bulkhead-holder");
  const exhausted = new Client("exhausted-holder");
  const stop = new Client("stop");
  const general = new Client("general");
  for (const client of [bulkhead, exhausted, stop, general, new Client("bypass"), new Client("cancel")]) {
    client.handler = (sql) => answer(sql, held);
  }
  const holders = [
    bulkhead.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", ["bulkhead:start_worker"]),
    exhausted.query("SELECT id, (state = 'running' AND claim_expires_at > clock_timestamp()) AS claim_open FROM outbox FOR UPDATE", [GOAL_A]),
  ];
  const store = {} as Store;
  await bind(store, new Client("main"), leaseOf({
    general: [general],
    bypass: [new Client("bypass")],
    stop: [stop],
    cancel: [new Client("cancel")],
  }));
  const started = Date.now();
  const claimed = store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  const live = store.assertCommandLive(OUTBOX_B, TOKEN);
  const done = store.completeCommand(OUTBOX_B, TOKEN, []);
  void claimed.catch(() => undefined);
  void live.catch(() => undefined);
  void done.catch(() => undefined);
  try {
    expect(await settle(Promise.all([claimed, live, done]), 100)).toBe("done");
    expect(Date.now() - started).toBeLessThan(100);
    expect(await claimed).toMatchObject([{ outbox_id: OUTBOX_B, goal_id: GOAL_B, kind: "stop_worker" }]);
    expect(await live).toMatchObject({ live: true });
    expect(await done).toMatchObject({ ok: true });
    expect(stop.calls.some((call) => call.sql.includes("pg_advisory_xact_lock"))).toBe(false);
    expect(stop.calls.some((call) => call.sql.includes("AS claim_open"))).toBe(false);
    expect(stop.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(true);
  } finally {
    held.release();
    await Promise.allSettled([claimed, live, done, ...holders]);
  }
});

it("R5-01 a mixed claim marks stop_worker before it waits on the startup bulkhead", async () => {
  const held = gates();
  const stop = new Client("stop");
  const general = new Client("general");
  for (const client of [stop, general]) client.handler = (sql) => answer(sql, held);
  const store = {} as Store;
  await bind(store, new Client("main"), leaseOf({
    general: [general],
    bypass: [new Client("bypass")],
    stop: [stop],
    cancel: [new Client("cancel")],
  }));
  const claimed = store.claimCommands({
    holder: "h1",
    kinds: ["stop_worker", "start_worker"],
    limit: 4,
    lease_ms: 1000,
  });
  void claimed.catch(() => undefined);
  try {
    const marked = await new Promise<"done" | "blocked">((resolve) => {
      const start = Date.now();
      const tick = (): void => {
        if (stop.calls.some((call) => call.sql.includes("SET state = 'running'"))) {
          resolve("done");
          return;
        }
        if (Date.now() - start >= 100) {
          resolve("blocked");
          return;
        }
        setTimeout(tick, 5);
      };
      tick();
    });
    expect(marked).toBe("done");
    const skip = stop.calls.findIndex((call) => call.sql.includes("SKIP LOCKED"));
    const bulk = stop.calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock"));
    expect(skip).toBeGreaterThanOrEqual(0);
    expect(bulk === -1 || bulk > skip).toBe(true);
    expect(stop.calls.some((call) => call.sql.includes("AS claim_open"))).toBe(false);
    expect(await settle(claimed, 40)).toBe("done");
    expect(await claimed).toMatchObject([{ outbox_id: OUTBOX_B, goal_id: GOAL_B, kind: "stop_worker" }]);
    expect(stop.calls.some((call) => call.sql.includes("pg_advisory_xact_lock"))).toBe(false);
    expect(stop.calls.filter((call) => call.sql === "COMMIT")).toHaveLength(1);
  } finally {
    held.release();
    await Promise.allSettled([claimed]);
  }
});
