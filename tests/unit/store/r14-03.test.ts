// R14-03: a replacement connection whose handshake spends the lane budget must
// not leave a started initialization query without a rejection handler. The
// production factory is driven end to end: the late driver rejection must not
// become an unhandledRejection, and the next replacement must serve the lane.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const OUTBOX = "o_01JD00000000000000000000B1";

const pgState = vi.hoisted(() => {
  const clients: Probe[] = [];
  const migrations: Array<{ version: number; sha256: string }> = [];
  const dateOffset = { v: 0 };
  let armBurn = false;
  let armSlow = false;

  class Probe {
    readonly sql: string[] = [];
    readonly listeners = new Map<string, Array<() => void>>();
    readonly pending: Array<{ reject(error: Error): void }> = [];
    ended = 0;
    readonly burnBudget: boolean;
    readonly slowConnect: boolean;

    constructor() {
      this.burnBudget = armBurn;
      this.slowConnect = armSlow;
      armBurn = false;
      armSlow = false;
      clients.push(this);
    }

    on(event: string, listener: () => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }

    emit(event: string): void {
      for (const listener of this.listeners.get(event) ?? []) listener();
    }

    async connect(): Promise<void> {
      if (this.slowConnect) {
        await new Promise((resolve) => { setTimeout(resolve, 1100); });
      }
      if (this.burnBudget) {
        // Answer inside the connect budget, then move the clock past the
        // deadline so the next initialization step starts already expired.
        await new Promise((resolve) => { setTimeout(resolve, 20); });
        dateOffset.v += 1500;
      }
    }

    async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
      this.sql.push(sql);
      if (this.burnBudget && sql.includes("set_config")) {
        return new Promise((_resolve, reject) => {
          this.pending.push({ reject });
        });
      }
      if (sql.includes("schema_migrations")) return { rows: migrations };
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
      if (sql.includes("SKIP LOCKED")) {
        return {
          rows: [{
            id: OUTBOX,
            goal_id: "g_01JD00000000000000000000C2",
            kind: "stop_worker",
            task_id: "t_01JD00000000000000000000T1",
            attempts: 0,
            slot_held: false,
            payload: { task_id: "t_01JD00000000000000000000T1", reason: "stop", grace_ms: 5000 },
            idem_key: "stop_worker:t_01JD00000000000000000000T1",
            rearm_count: 0,
            spawn_intent_at: null,
            spawn_host: null,
            kill_requested: false,
          }],
        };
      }
      return { rows: [] };
    }

    async end(): Promise<void> {
      this.ended += 1;
      const waiting = this.pending.splice(0);
      for (const item of waiting) item.reject(Object.assign(new Error("socket_closed"), { code: "ECONNRESET" }));
    }
  }

  return {
    clients,
    migrations,
    dateOffset,
    Probe,
    arm(): void { armBurn = true; },
    armSlow(): void { armSlow = true; },
  };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Probe },
}));

interface Claimed {
  outbox_id: string;
  claim_token: string;
}

interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  claimCommands(query: {
    holder: string;
    kinds: readonly string[];
    limit: number;
    lease_ms: number;
  }): Promise<Claimed[]>;
}

interface Factory {
  create(kind: string, config: unknown, options?: unknown): Store;
}

function blobs(root: string): void {
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then((value: unknown) => value, (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

async function openStore(label: string): Promise<Store> {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Array<{ version: number; sha256: string }>
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const EventStoreFactory = await importOrFail<Factory>("src/infra/store/index.ts", "EventStoreFactory");
  pgState.migrations.splice(0, pgState.migrations.length, ...listMigrationFiles(repoPath("migrations")));
  pgState.clients.splice(0, pgState.clients.length);
  const root = tmp(label);
  blobs(root);
  const store = EventStoreFactory.create("postgres", {
    database_url: "postgres://store@127.0.0.1:1/cimedic",
    tenant_id: "default",
    data_dir: root,
    host_id: "host-a",
  }, { migrationsDir: repoPath("migrations") });
  await store.start();
  return store;
}

const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };

it("R14-03 a replacement that starts initialization past the deadline leaves no unhandled rejection", async () => {
  const realNow = Date.now.bind(Date);
  const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + pgState.dateOffset.v);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const store = await openStore("r14-03-burn");
  try {
    expect(pgState.clients.length).toBe(9);
    const stop = pgState.clients[7];
    expect(stop).toBeDefined();
    const born = pgState.clients.length;
    pgState.arm();
    stop?.emit("error");
    const started = performance.now();
    const outcome = await take(store.claimCommands(STOP_QUERY), 2500);
    const elapsed = performance.now() - started;
    expect(outcome).not.toBe("slow");
    expect(Array.isArray(outcome)).toBe(true);
    expect((outcome as Claimed[]).map((row) => row.outbox_id)).toEqual([OUTBOX]);
    await sleep(50);
    expect(unhandled).toEqual([]);
    const replacements = pgState.clients.slice(born);
    expect(replacements.length).toBeGreaterThanOrEqual(2);
    expect(replacements[0]?.burnBudget).toBe(true);
    expect(replacements[0]?.ended).toBeGreaterThan(0);
    // The expired budget must be noticed before initialization is started.
    expect(replacements[0]?.sql.some((sql) => sql.includes("set_config"))).toBe(false);
    expect(replacements[1]?.sql.some((sql) => sql.includes("SKIP LOCKED"))).toBe(true);
    expect(elapsed).toBeLessThan(1500);
  } finally {
    await store.dispose();
    process.removeListener("unhandledRejection", onUnhandled);
    spy.mockRestore();
    pgState.dateOffset.v = 0;
  }
});

it("R14-03 a replacement whose connect outruns the budget still yields the lane to the next connection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  const store = await openStore("r14-03-slow");
  try {
    expect(pgState.clients.length).toBe(9);
    const stop = pgState.clients[7];
    expect(stop).toBeDefined();
    const born = pgState.clients.length;
    pgState.armSlow();
    stop?.emit("error");
    const outcome = await take(store.claimCommands(STOP_QUERY), 3000);
    expect(outcome).not.toBe("slow");
    expect(Array.isArray(outcome)).toBe(true);
    expect((outcome as Claimed[]).map((row) => row.outbox_id)).toEqual([OUTBOX]);
    const replacements = pgState.clients.slice(born);
    expect(replacements.length).toBeGreaterThanOrEqual(2);
    expect(replacements[0]?.slowConnect).toBe(true);
    expect(replacements[0]?.ended).toBeGreaterThan(0);
    expect(replacements[0]?.sql.some((sql) => sql.includes("set_config"))).toBe(false);
    expect(replacements[1]?.sql.some((sql) => sql.includes("SKIP LOCKED"))).toBe(true);
    await sleep(150);
    expect(unhandled).toEqual([]);
  } finally {
    await store.dispose();
    process.removeListener("unhandledRejection", onUnhandled);
  }
});
