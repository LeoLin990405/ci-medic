// A broken pg client must leave the pool, and dispose must not reconnect.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";

function connectionError(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

class Probe {
  readonly sql: string[] = [];
  readonly handlers = new Map<string, (error?: unknown) => void | Promise<void>>();
  connects = 0;
  ended = 0;
  connectGate: Promise<void> | undefined;
  failCode: string | undefined;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (this.failCode !== undefined) throw connectionError(this.failCode);
    return { rows: [] };
  }

  on(event: string, listener: (error?: unknown) => void | Promise<void>): void {
    this.handlers.set(event, listener);
  }

  async connect(): Promise<void> {
    if (this.connects > 0) throw new Error("Client has already been connected. You cannot reuse a client.");
    this.connects += 1;
    if (this.connectGate !== undefined) await this.connectGate;
  }

  async end(): Promise<void> {
    this.ended += 1;
    const handler = this.handlers.get("end");
    if (handler !== undefined) handler();
  }

  emitError(error: unknown): void {
    const handler = this.handlers.get("error");
    if (handler !== undefined) void handler(error);
  }

  async fireEnd(): Promise<void> {
    const handler = this.handlers.get("end");
    if (handler !== undefined) await handler();
  }
}

interface Held {
  client: Probe;
  release(reason?: unknown): void;
}

interface PoolHooks {
  spawn?: (dead: Probe) => Promise<Probe>;
  closed?: { current: boolean };
}

interface Store {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
  revokeLease(goalId: string, holder: string, epoch: number): Promise<{ epoch: number }>;
}

interface ListenHost {
  factory?: () => Probe;
  replace?: (listen: Probe) => void;
}

function config(name: string): { tenant_id: string; data_dir: string; host_id: string } {
  return { tenant_id: "default", data_dir: tmp(name), host_id: "host-a" };
}

it("R4-04 a connection failure is not returned to the pool", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Probe[], hooks?: PoolHooks) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: unknown[] }> },
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: () => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const dead = new Probe();
  dead.failCode = "ECONNRESET";
  const spawned = new Probe();
  const pool = createLeasePool([dead], { spawn: async () => spawned });
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, config("r4-dead-pool"), undefined, undefined, {
    lease: () => pool(),
  });
  await expect(store.revokeLease(GOAL, "h1", 1)).rejects.toMatchObject({ name: "StoreUnavailable" });
  const next = await pool();
  expect(next.client).toBe(spawned);
  expect(dead.ended).toBe(1);
  next.release();
});

it("R4-04 an idle client error is replaced", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Probe[], hooks?: PoolHooks) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const first = new Probe();
  const replacement = new Probe();
  let spawned = 0;
  const pool = createLeasePool([first], {
    spawn: async () => {
      spawned += 1;
      return replacement;
    },
  });
  first.emitError(connectionError("ECONNRESET"));
  const next = await pool();
  expect(next.client).toBe(replacement);
  expect(first.ended).toBe(1);
  expect(spawned).toBe(1);
  next.release();
});

it("R4-04 a dead pool without a replacement is StoreUnavailable", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Probe[], hooks?: PoolHooks) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const client = new Probe();
  const pool = createLeasePool([client]);
  const held = await pool();
  held.release(connectionError("08006"));
  await expect(pool()).rejects.toMatchObject({ name: "StoreUnavailable" });
  expect(client.ended).toBe(1);
});

it("R4-04 dispose after subscribe does not reconnect and a second dispose is idle", async () => {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: unknown[] }> },
      config: unknown,
      hooks: undefined,
      listen: Probe,
      lane: undefined,
      host?: ListenHost,
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  const clients: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe();
    clients.push(probe);
    return probe;
  };
  const first = factory();
  await first.connect();
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, config("r4-dispose"), undefined, first, undefined, {
    factory,
  });
  await store.subscribe("goal_events", () => undefined);
  await disposePostgres(store);
  expect(first.ended).toBe(1);
  expect(clients).toHaveLength(1);
  await disposePostgres(store);
  expect(first.ended).toBe(1);
  expect(clients).toHaveLength(1);
});

it("R4-04 dispose awaits an in-flight reconnect and ends the raced client", async () => {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: unknown[] }> },
      config: unknown,
      hooks: undefined,
      listen: Probe,
      lane: undefined,
      host?: ListenHost,
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  let open = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  const clients: Probe[] = [];
  const replaced: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe();
    if (clients.length > 0) probe.connectGate = gate;
    clients.push(probe);
    return probe;
  };
  const first = factory();
  await first.connect();
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, config("r4-race"), undefined, first, undefined, {
    factory,
    replace(next) {
      replaced.push(next);
    },
  });
  await store.subscribe("goal_events", () => undefined);
  const reconnecting = first.fireEnd();
  const disposing = disposePostgres(store);
  open();
  await disposing;
  await reconnecting;
  const raced = clients[1];
  expect(raced).toBeDefined();
  expect(raced?.ended).toBe(1);
  expect(clients).toHaveLength(2);
  expect(replaced).toHaveLength(0);
  const endedFirst = first.ended;
  const endedRaced = raced?.ended ?? 0;
  await disposePostgres(store);
  expect(first.ended).toBe(endedFirst);
  expect(raced?.ended).toBe(endedRaced);
  expect(clients).toHaveLength(2);
});
