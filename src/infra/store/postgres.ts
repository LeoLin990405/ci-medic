// Postgres open path. start() checks the schema, then binds the SQL store.
// It does not apply migrations.
import { resolve } from "node:path";
import type { EventStore } from "../../orchestration/index.js";
import { Aborted, StoreUnavailable } from "./errors.js";
import { listMigrationFiles, type Queryable } from "./migrate.js";
import { assertPrivateBlobs, sweepBlobTemps, warmDiskHelpersAsync } from "./postgres/disk.js";
import { applySessionSettings, bindPostgres, endClientOnce, endClientWithin, markPostgresDisposing, shutdownPostgresEngine, type PgHooks } from "./postgres/engine.js";
import { APP_ROLE_MUTATE_SQL, checkHostStartup } from "./startup.js";

export interface PostgresSession {
  readonly kind: "postgres" | "fake";
  readonly config: unknown;
  readonly options?: { readonly migrationsDir?: string; readonly hooks?: PgHooks };
}

interface PgClient extends Queryable {
  connect(): Promise<void>;
  end(): Promise<void>;
  on(event: "notification", listener: (message: { channel?: string; payload?: string }) => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
  on(event: "end", listener: () => void): void;
}

const CONNECT_BUDGET_MS = 10_000;
/** Stop, bypass, and cancel replacements. One clock covers connect and session SQL. */
const REPLACEMENT_LANE_MS = 1000;
/** General pool and the primary. Same shared clock, longer budget. */
const REPLACEMENT_GENERAL_MS = 2500;

function withinBudget<T>(pending: Promise<T>, deadline: number): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) {
    // The caller's operation already started. Its eventual rejection must stay
    // handled even though this wait refuses immediately (R14-03).
    pending.then(() => undefined, () => undefined);
    return Promise.reject(new StoreUnavailable());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new StoreUnavailable());
    }, left);
    pending.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    }, (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

interface Boot {
  readonly gate: PoolGate;
  readonly opened: Set<PgClient>;
  readonly settled: Promise<void>;
  finish(): void;
}

const runtime = new WeakMap<object, PgClient>();
const listeners = new WeakMap<object, PgClient>();
const lanes = new WeakMap<object, Set<PgClient>>();
const poolGates = new WeakMap<object, PoolGate>();
const disposals = new WeakMap<object, Promise<void>>();
const boots = new WeakMap<object, Boot>();

const FATAL_CONNECTION = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT",
  "57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006", "08007",
]);

export interface PoolGate {
  current: boolean;
  pending: Set<Promise<unknown>>;
}

export interface LeasePoolOptions<T extends Queryable> {
  spawn?: (dead: T) => Promise<T>;
  closed?: PoolGate;
  /** Upper bound for on-demand growth. Omitted pools stay at the clients they were given. */
  max?: number;
}

export interface PgPoolLease<T extends Queryable> {
  readonly client: T;
  release(reason?: unknown, retire?: boolean): void;
}

function fatalConnection(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && FATAL_CONNECTION.has(code);
}

function abortedEvict(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  return reason.message === "aborted_evict" || reason.message === "cancel_timeout_evict";
}

function clientOn(client: Queryable, event: "error" | "end", listener: () => void): void {
  const holder = client as Queryable & { on?: (name: string, fn: () => void) => void };
  holder.on?.(event, listener);
}

/** Exclusive lease. A broken client is destroyed and, when a spawn hook exists, replaced. */
export function createLeasePool<T extends Queryable>(
  clients: readonly T[],
  options?: LeasePoolOptions<T>,
): () => Promise<PgPoolLease<T>> {
  const free: T[] = [];
  const dead = new WeakSet<T>();
  const waiters: Array<{ give(client: T): void; fail(): void }> = [];
  let leased = 0;
  let spawning = 0;
  const eager = clients.length;
  const requested = options?.max;
  const max = requested !== undefined && Number.isFinite(requested) ? Math.max(eager, requested) : eager;
  const elastic = max > eager;
  const closed = (): boolean => options?.closed?.current === true;

  const rejectWaiters = (): void => {
    const pending = waiters.splice(0);
    for (const waiter of pending) waiter.fail();
  };

  const offer = (client: T): void => {
    if (dead.has(client) || closed()) return;
    const waiter = waiters.shift();
    if (waiter === undefined) {
      free.push(client);
      return;
    }
    leased += 1;
    waiter.give(client);
  };

  const startSpawn = (sample: T): void => {
    const spawn = options?.spawn;
    if (spawn === undefined || closed()) return;
    spawning += 1;
    const startedAt = Date.now();
    const job = spawn(sample).then((fresh) => {
      spawning -= 1;
      if (closed() || dead.has(fresh)) {
        if (free.length === 0 && leased === 0 && spawning === 0) rejectWaiters();
        return;
      }
      watch(fresh);
      offer(fresh);
    }, () => {
      spawning -= 1;
      // A hung handshake must not leave spawning stuck at 1 while a borrower
      // is waiting. Retry only after the attempt actually spent time, so a
      // synchronous rejection cannot tight-loop.
      const again = clients[0];
      const live = free.length + leased + spawning;
      const restore = waiters.length > 0 || (!elastic && live < eager);
      if (!closed() && again !== undefined && restore && live < max && Date.now() - startedAt > 0) {
        startSpawn(again);
        return;
      }
      if (free.length === 0 && leased === 0 && spawning === 0) rejectWaiters();
    });
    const pending = options?.closed?.pending;
    pending?.add(job);
    void job.then(() => { pending?.delete(job); });
  };

  const refill = (sample: T): void => {
    if (closed()) return;
    if (options?.spawn === undefined) {
      if (free.length === 0 && leased === 0 && spawning === 0) rejectWaiters();
      return;
    }
    const live = free.length + leased + spawning;
    if (elastic) {
      if (live < max && (waiters.length > 0 || live < eager)) startSpawn(sample);
      return;
    }
    const missing = eager - live;
    for (let count = 0; count < missing; count += 1) startSpawn(sample);
  };

  const retire = (client: T, allowSpawn: boolean, fromEnd: boolean): void => {
    if (dead.has(client)) return;
    dead.add(client);
    const index = free.indexOf(client);
    if (index >= 0) free.splice(index, 1);
    if (!fromEnd) void endClientOnce(client);
    if (allowSpawn && !closed()) refill(client);
    else if (free.length === 0 && leased === 0 && spawning === 0) rejectWaiters();
  };

  const watch = (client: T): void => {
    clientOn(client, "error", () => retire(client, true, false));
    clientOn(client, "end", () => retire(client, !closed(), true));
  };

  for (const client of clients) {
    watch(client);
    free.push(client);
  }

  return () => new Promise((resolve, reject) => {
    if (closed()) {
      reject(new StoreUnavailable());
      return;
    }
    const give = (client: T): void => {
      let released = false;
      resolve({
        client,
        release(reason?: unknown, discard = false) {
          if (released) return;
          released = true;
          leased -= 1;
          if (closed() || dead.has(client)) {
            if (!dead.has(client)) retire(client, false, false);
            else refill(client);
            return;
          }
          if (discard || (reason !== undefined && (fatalConnection(reason) || abortedEvict(reason)))) {
            retire(client, true, false);
            return;
          }
          offer(client);
        },
      });
    };
    const next = free.pop();
    if (next !== undefined && !dead.has(next)) {
      leased += 1;
      give(next);
      return;
    }
    const sample = clients[0];
    if (leased > 0 || spawning > 0 || (options?.spawn !== undefined && max > 0 && sample !== undefined)) {
      waiters.push({ give, fail: () => reject(new StoreUnavailable()) });
      if (elastic && sample !== undefined) {
        const live = free.length + leased + spawning;
        if (live < max) startSpawn(sample);
      } else if (leased === 0 && spawning === 0 && sample !== undefined) {
        refill(sample);
        if (spawning === 0 && free.length === 0) rejectWaiters();
      }
      return;
    }
    reject(new StoreUnavailable());
  });
}

const TRANSIENT_CONNECT = new Set(["ECONNREFUSED", "ECONNRESET", "EPERM", "EACCES"]);

function driverCode(error: unknown): string | undefined {
  const seen = new Set<unknown>();
  const walk = (value: unknown): string | undefined => {
    if (typeof value !== "object" || value === null || seen.has(value)) return undefined;
    seen.add(value);
    if ("code" in value) {
      const code = (value as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
    }
    if ("cause" in value) {
      const nested = walk((value as { cause?: unknown }).cause);
      if (nested !== undefined) return nested;
    }
    const nested = (value as { errors?: unknown }).errors;
    if (!Array.isArray(nested)) return undefined;
    for (const item of nested) {
      const code = walk(item);
      if (code !== undefined) return code;
    }
    return undefined;
  };
  return walk(error);
}

function transientConnect(error: unknown): boolean {
  const code = driverCode(error);
  return code !== undefined && TRANSIENT_CONNECT.has(code);
}

function pause(gate: PoolGate, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let pending = true;
    let timer = 0;
    const finish = (): void => {
      if (!pending) return;
      pending = false;
      clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, ms) as unknown as number;
    const poll = (): void => {
      if (!pending) return;
      if (gate.current) {
        finish();
        return;
      }
      setTimeout(poll, 20);
    };
    setTimeout(poll, 20);
  });
}

async function connectWithinBudget<T extends PgClient>(
  gate: PoolGate,
  open: () => T,
): Promise<T> {
  const deadline = Date.now() + CONNECT_BUDGET_MS;
  let last: unknown;
  for (;;) {
    if (gate.current) throw new Aborted();
    if (last !== undefined && Date.now() >= deadline) throw StoreUnavailable.wrap(last);
    const client = open();
    try {
      await client.connect();
    } catch (error) {
      await endClientOnce(client);
      if (gate.current) throw new Aborted();
      if (!transientConnect(error)) throw StoreUnavailable.wrap(error);
      last = error;
      const slice = Math.min(200, deadline - Date.now());
      if (slice <= 0) throw StoreUnavailable.wrap(last);
      await pause(gate, slice);
      continue;
    }
    if (gate.current) {
      await endClientOnce(client);
      throw new Aborted();
    }
    return client;
  }
}

async function connectTracked(gate: PoolGate, client: PgClient): Promise<void> {
  if (gate.current) throw new Aborted();
  try {
    await client.connect();
  } catch (error) {
    await endClientOnce(client);
    if (gate.current) throw new Aborted();
    throw error;
  }
  if (gate.current) {
    await endClientOnce(client);
    throw new Aborted();
  }
}

function generalCeiling(config: unknown): number {
  if (typeof config !== "object" || config === null) return 24;
  const raw = (config as { pool_size?: unknown }).pool_size;
  const parsed = Number(raw ?? 24);
  if (!Number.isFinite(parsed)) return 24;
  return Math.max(24, parsed);
}

export async function startPostgres(store: object, session: PostgresSession): Promise<void> {
  const dataDir = dataDirOf(session);
  assertPrivateBlobs(dataDir);
  sweepBlobTemps(dataDir, hostIdOf(session));
  const url = databaseUrl(session);
  if (url === undefined) throw new StoreUnavailable();
  let finish = (): void => undefined;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const gate: PoolGate = { current: false, pending: new Set() };
  const boot: Boot = { gate, opened: new Set(), settled, finish };
  boots.set(store, boot);
  poolGates.set(store, gate);
  let client: PgClient | undefined;
  let listen: PgClient | undefined;
  const general: PgClient[] = [];
  const bypass: PgClient[] = [];
  const stop: PgClient[] = [];
  const cancel: PgClient[] = [];
  try {
    const loaded = await import("pg");
    if (gate.current) throw new Aborted();
    const ctor = loaded.default.Client;
    const open = (): PgClient => {
      if (gate.current) throw new Aborted();
      const created = new ctor({ connectionString: url, connectionTimeoutMillis: 5000 });
      created.on("error", ignoreClientError);
      boot.opened.add(created);
      created.on("end", () => {
        boot.opened.delete(created);
        lanes.get(store)?.delete(created);
      });
      return created;
    };
    client = await connectWithinBudget(gate, open);
    if (gate.current) throw new Aborted();
    await checkHostStartup(client, listMigrationFiles(migrationsDir(session)));
    if (gate.current) throw new Aborted();
    await applySessionSettings(client, session.config);
    if (gate.current) throw new Aborted();
    const listenFactory = (): PgClient => open();
    listen = listenFactory();
    await connectTracked(gate, listen);
    for (let i = 0; i < 2; i += 1) {
      const extra = open();
      general.push(extra);
      await connectTracked(gate, extra);
      if (gate.current) throw new Aborted();
      await applySessionSettings(extra, session.config);
    }
    for (let i = 0; i < 3; i += 1) {
      const extra = open();
      bypass.push(extra);
      await connectTracked(gate, extra);
      if (gate.current) throw new Aborted();
      await applySessionSettings(extra, session.config);
    }
    for (const bucket of [stop, cancel]) {
      const extra = open();
      bucket.push(extra);
      await connectTracked(gate, extra);
      if (gate.current) throw new Aborted();
      await applySessionSettings(extra, session.config);
    }
    if (gate.current) throw new Aborted();
    runtime.set(store, client);
    listeners.set(store, listen);
    const laneClients = new Set([...general, ...bypass, ...stop, ...cancel]);
    lanes.set(store, laneClients);
    const connectReplacement = async (budgetMs: number): Promise<PgClient> => {
      if (gate.current) throw new StoreUnavailable();
      const extra = open();
      const deadline = Date.now() + budgetMs;
      try {
        // Refuse before starting an operation whose result nobody would wait
        // for: a late driver rejection must not become unhandled (R14-03).
        if (Date.now() >= deadline) throw new StoreUnavailable();
        await withinBudget(extra.connect(), deadline);
        if (gate.current) throw new StoreUnavailable();
        if (Date.now() >= deadline) throw new StoreUnavailable();
        await withinBudget(applySessionSettings(extra, session.config), deadline);
      } catch (error) {
        await endClientWithin(extra, 100);
        throw error;
      }
      if (gate.current) {
        await endClientWithin(extra, 100);
        throw new StoreUnavailable();
      }
      return extra;
    };
    const replaceClient = async (budgetMs: number): Promise<PgClient> => {
      const extra = await connectReplacement(budgetMs);
      laneClients.add(extra);
      return extra;
    };
    const replacePrimary = async (): Promise<PgClient> => {
      const extra = await connectReplacement(REPLACEMENT_GENERAL_MS);
      runtime.set(store, extra);
      return extra;
    };
    const closed = { closed: gate };
    const leaseGeneral = createLeasePool(general, { ...closed, max: generalCeiling(session.config), spawn: () => replaceClient(REPLACEMENT_GENERAL_MS) });
    const leaseBypass = createLeasePool(bypass, { ...closed, spawn: () => replaceClient(REPLACEMENT_LANE_MS) });
    const leaseStop = createLeasePool(stop, { ...closed, spawn: () => replaceClient(REPLACEMENT_LANE_MS) });
    const leaseCancel = createLeasePool(cancel, { ...closed, spawn: () => replaceClient(REPLACEMENT_LANE_MS) });
    await warmDiskHelpersAsync();
    bindPostgres(store as EventStore, client, session.config, session.options?.hooks, listen, {
      lease(kind) {
        if (kind === "stop") return leaseStop();
        if (kind === "cancel") return leaseCancel();
        return kind === "bypass" ? leaseBypass() : leaseGeneral();
      },
    }, {
      factory: listenFactory,
      replace(next) {
        replaceListen(store, next as PgClient);
      },
      release(client) {
        boot.opened.delete(client as PgClient);
      },
      openPrimary: () => replacePrimary(),
      replacePrimary(next) {
        runtime.set(store, next as PgClient);
      },
    });
    await reconcileBlobLedger(store);
  } catch (error) {
    gate.current = true;
    runtime.delete(store);
    listeners.delete(store);
    lanes.delete(store);
    poolGates.delete(store);
    await Promise.all([...boot.opened].map((extra) => endClientWithin(extra)));
    throw error;
  } finally {
    finish();
  }
}

function ignoreClientError(): void {
  return undefined;
}

async function reconcileBlobLedger(store: object): Promise<void> {
  const started = store as { reclaimBlobs?: () => Promise<void> };
  if (started.reclaimBlobs === undefined) return;
  await started.reclaimBlobs();
}

function replaceListen(store: object, listen: PgClient): void {
  listeners.set(store, listen);
}

export function disposePostgres(store: object): Promise<void> {
  const existing = disposals.get(store);
  if (existing !== undefined) return existing;
  const job = closePostgres(store);
  disposals.set(store, job);
  return job;
}

async function closePostgres(store: object): Promise<void> {
  // Stop reconnects before any listener socket is closed. An end event during
  // endOpened would otherwise open a client from a factory that already throws.
  markPostgresDisposing(store);
  const boot = boots.get(store);
  const gate = boot?.gate ?? poolGates.get(store);
  if (gate !== undefined) gate.current = true;
  const endOpened = async (): Promise<void> => {
    const clients = [...(boot?.opened ?? []), ...(lanes.get(store) ?? [])];
    const primary = runtime.get(store);
    const listen = listeners.get(store);
    if (primary !== undefined) clients.push(primary);
    if (listen !== undefined) clients.push(listen);
    // Bounded: a client whose end() never settles is abandoned instead of holding dispose().
    await Promise.all(clients.map((client) => endClientWithin(client)));
  };
  await endOpened();
  await shutdownPostgresEngine(store);
  if (boot !== undefined) await boot.settled;
  await endOpened();
  if (gate !== undefined) {
    while (gate.pending.size > 0) {
      const batch = [...gate.pending];
      await Promise.all(batch.map((pending) => Promise.resolve(pending).catch(() => undefined)));
    }
  }
  runtime.delete(store);
  listeners.delete(store);
  lanes.delete(store);
  poolGates.delete(store);
}

export async function migrationStatus(
  store: object,
  session: PostgresSession,
): Promise<{ current: string; latest: string; checksums_ok: boolean }> {
  const client = runtime.get(store);
  if (client === undefined) throw new StoreUnavailable();
  return checkHostStartup(client, listMigrationFiles(migrationsDir(session)));
}

export async function appRoleCanMutateEvents(store: object): Promise<boolean> {
  const client = runtime.get(store);
  if (client === undefined) throw new StoreUnavailable();
  const result = await client.query(APP_ROLE_MUTATE_SQL);
  return result.rows[0]?.["can_mutate"] !== false;
}

function dataDirOf(session: PostgresSession): string {
  if (typeof session.config !== "object" || session.config === null) return resolve("data");
  const dir = (session.config as { data_dir?: unknown }).data_dir;
  return resolve(typeof dir === "string" ? dir : "data");
}

function hostIdOf(session: PostgresSession): string {
  if (typeof session.config !== "object" || session.config === null) return "host";
  const host = (session.config as { host_id?: unknown }).host_id;
  return typeof host === "string" && host.length > 0 ? host : "host";
}

function databaseUrl(session: PostgresSession): string | undefined {
  if (typeof session.config !== "object" || session.config === null) return undefined;
  const url = (session.config as { database_url?: unknown }).database_url;
  return typeof url === "string" ? url : undefined;
}

function migrationsDir(session: PostgresSession): string {
  return session.options?.migrationsDir ?? "migrations";
}
