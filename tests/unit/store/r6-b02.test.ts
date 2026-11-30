// A mixed claim returns stop tokens before anyone waits on the startup bulkhead.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL_B = "g_01JD00000000000000000000C3";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX_B = "o_01JD00000000000000000000C3";
const TOKEN = "t".repeat(16);

class Client {
  readonly calls: string[] = [];
  handler: (sql: string) => Record<string, unknown>[] | Promise<Record<string, unknown>[] | undefined> | undefined = () => undefined;

  constructor(readonly name: string) {}

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push(sql);
    const custom = await this.handler(sql);
    return { rows: custom ?? [] };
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
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; kind: string }>>;
  assertCommandLive(outboxId: string, token: string): Promise<{ live: boolean }>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
}

async function bind(store: Store, lease: (kind: Kind) => Promise<Held>): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Client, config: unknown, hooks: undefined, listen: undefined, lane: { lease: (kind: Kind) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, new Client("main"), {
    tenant_id: "default", data_dir: tmp("r6-stop"), host_id: "host-a",
  }, undefined, undefined, { lease });
}

function settle(work: Promise<unknown>, ms: number): Promise<"done" | "blocked"> {
  return Promise.race([
    work.then(() => "done" as const, () => "done" as const),
    new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), ms);
    }),
  ]);
}

const parked: Array<() => void> = [];

function releaseParked(): void {
  for (const release of parked.splice(0)) release();
}

function answer(sql: string, holdBulkhead: boolean): Record<string, unknown>[] | Promise<Record<string, unknown>[] | undefined> | undefined {
  if (holdBulkhead && sql.includes("pg_advisory_xact_lock")) {
    return new Promise((resolve) => {
      parked.push(() => resolve([]));
    });
  }
  if (sql.includes("SKIP LOCKED")) {
    return [{
      id: OUTBOX_B, goal_id: GOAL_B, kind: "stop_worker", task_id: TASK, attempts: 0, slot_held: false,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK}`,
      rearm_count: 0, spawn_intent_at: null, spawn_host: null, kill_requested: false,
    }];
  }
  if (sql.includes("AS fresh") && sql.includes("JOIN goals")) {
    return [{
      claim_token: TOKEN, state: "running", goal_id: GOAL_B, task_id: TASK,
      fresh: true, kill_requested: false, goal_state: "classify",
    }];
  }
  if (sql.includes("FOR UPDATE") && sql.includes("claim_token")) {
    return [{
      id: OUTBOX_B, goal_id: GOAL_B, task_id: TASK, kind: "stop_worker", state: "running",
      claim_token: TOKEN, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
      last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
      last_claim_token: null, idem_key: `stop_worker:${TASK}`,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, fingerprint: "fp",
      rearm_count: 0, fresh: true,
    }];
  }
  // A live claim update now reports the row it changed. Zero rows means the lease died.
  if (sql.includes("SET state = 'done'")) return [{ id: OUTBOX_B }];
  return [];
}

it("R6-02 a mixed claim returns the stop token while the startup bulkhead stays locked", async () => {
  const barrier = new Client("barrier");
  const stop = new Client("stop");
  const general = new Client("general");
  const spare = new Client("general-2");
  for (const client of [barrier, stop, general, spare]) client.handler = (sql) => answer(sql, true);
  const store = {} as Store;
  await bind(store, leaseOf({
    general: [general, spare],
    bypass: [new Client("bypass")],
    stop: [stop],
    cancel: [new Client("cancel")],
  }));
  const held = barrier.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)");
  void held.catch(() => undefined);
  const started = Date.now();
  const mixed = store.claimCommands({
    holder: "h1", kinds: ["stop_worker", "start_worker"], limit: 4, lease_ms: 1000,
  });
  const follow = (async () => {
    await mixed;
    const again = store.claimCommands({ holder: "h2", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
    const live = store.assertCommandLive(OUTBOX_B, TOKEN);
    const done = store.completeCommand(OUTBOX_B, TOKEN, []);
    return Promise.all([again, live, done]);
  })();
  void mixed.catch(() => undefined);
  void follow.catch(() => undefined);
  try {
    expect(await settle(mixed, 80)).toBe("done");
    expect(await mixed).toMatchObject([{ outbox_id: OUTBOX_B, kind: "stop_worker" }]);
    expect(await settle(follow, 80)).toBe("done");
    const [again, live, done] = await follow;
    expect(again).toMatchObject([{ outbox_id: OUTBOX_B, kind: "stop_worker" }]);
    expect(live).toMatchObject({ live: true });
    expect(done).toMatchObject({ ok: true });
    expect(Date.now() - started).toBeLessThan(200);
    expect(stop.calls.some((sql) => sql.includes("pg_advisory_xact_lock"))).toBe(false);
    expect(barrier.calls.some((sql) => sql.includes("pg_advisory_xact_lock"))).toBe(true);
    expect(await settle(held, 20)).toBe("blocked");
  } finally {
    releaseParked();
    await Promise.allSettled([mixed, follow, held]);
  }
});
