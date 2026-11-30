// R10-07: every tenant listens on the same two Postgres channels. The NOTIFY
// payload names its tenant, and a store hands a signal on only when that
// tenant is its own. The listener keeps its own goal id, which the frozen
// acceptance reads, and never sees another tenant's.
// Closing a listen client is bounded. A dead client whose end() never settles
// used to hold the next reconnect and dispose() for good. A first LISTEN that
// fails starts the same recovery a dropped connection does.
import { expect, it, vi } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";

type Rows = Record<string, unknown>[];
type Signal = (goalId?: string) => void;

interface Store {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: Signal): Promise<() => void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
}

/** What Postgres does with pg_notify: hands the payload to every session listening on the channel. */
class Bus {
  readonly sent: Array<[string, string]> = [];
  private readonly sessions = new Set<Probe>();

  join(session: Probe): void {
    this.sessions.add(session);
  }

  /** An ended session is not listening any more. */
  leave(session: Probe): void {
    this.sessions.delete(session);
  }

  notify(channel: string, payload: string): void {
    this.sent.push([channel, payload]);
    for (const session of this.sessions) session.receive(channel, payload);
  }
}

class Probe {
  readonly sql: string[] = [];
  readonly connection = { stream: { destroy: (): void => { this.destroyed += 1; } } };
  connects = 0;
  ended = 0;
  destroyed = 0;
  hangEnd = false;
  refuseListen = false;
  private readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();

  constructor(private readonly bus: Bus) {
    bus.join(this);
  }

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  removeAllListeners(event?: string): void {
    if (event === undefined) {
      this.handlers.clear();
      return;
    }
    this.handlers.delete(event);
  }

  async connect(): Promise<void> {
    this.connects += 1;
  }

  async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (sql.startsWith("LISTEN") && this.refuseListen) {
      this.refuseListen = false;
      throw new Error("listen refused");
    }
    return { rows: [] };
  }

  end(): Promise<void> {
    this.ended += 1;
    this.bus.leave(this);
    if (this.hangEnd) return new Promise(() => undefined);
    return Promise.resolve();
  }

  receive(channel: string, payload: string): void {
    this.handlers.get("notification")?.({ channel, payload });
  }

  /** The connection dropped. Resolves once the recovery this starts has finished. */
  fireEnd(): Promise<void> {
    return Promise.resolve(this.handlers.get("end")?.());
  }
}

/** The main client of each store. Its pg_notify calls reach every listener on the bus. */
class Db {
  constructor(private readonly bus: Bus) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (sql.includes("pg_notify")) {
      this.bus.notify(String(params[0]), String(params[1]));
      return { rows: [] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("count(*)")) return { rows: [{ n: 0 }] };
    return { rows: [] };
  }
}

function goal(ref: string): Record<string, unknown> {
  return receivedDraft({ externalRef: ref }) as Record<string, unknown>;
}

interface ListenHost {
  factory?: () => Probe;
  replace?: (listen: Probe) => void;
}

async function bind(
  db: Db,
  config: Record<string, unknown>,
  listen: Probe | undefined,
  host: ListenHost | undefined,
): Promise<Store> {
  const bindPostgres = await importOrFail<(
    store: Store,
    client: Db,
    config: unknown,
    hooks: undefined,
    listen: Probe | undefined,
    lane: undefined,
    host: ListenHost | undefined,
  ) => void>("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, config, undefined, listen, undefined, host);
  return store;
}

async function until(ready: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error(label);
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then(() => "settled", (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

it("R10-07 a notification reaches only the tenant that committed it, before and after a reconnect", async () => {
  const bus = new Bus();
  const db = new Db(bus);
  const replacements: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe(bus);
    replacements.push(probe);
    return probe;
  };
  const firstA = new Probe(bus);
  const firstB = new Probe(bus);
  const storeA = await bind(db, { tenant_id: "tenant-a", data_dir: tmp("r10-a"), host_id: "host-a" }, firstA, { factory });
  const storeB = await bind(db, { tenant_id: "tenant-b", data_dir: tmp("r10-b"), host_id: "host-b" }, firstB, { factory });
  const seenA: Array<string | undefined> = [];
  const seenB: Array<string | undefined> = [];
  await storeA.subscribe("goal_events", (goalId) => {
    seenA.push(goalId);
  });
  await storeB.subscribe("goal_events", (goalId) => {
    seenB.push(goalId);
  });

  const first = await storeA.createGoal({ draft: goal("r10-a1") }, { max_active: 4 });
  const goalA1 = String(first.goal["goal_id"]);
  expect({ a: seenA, b: seenB }).toEqual({ a: [goalA1], b: [] });

  // tenant-a's listener drops and comes back on a fresh client.
  const dropped = firstA.fireEnd();
  void dropped.catch(() => undefined);
  await until(() => replacements[0]?.sql.includes("LISTEN commands_ready"), "tenant-a did not reconnect");
  const second = await storeA.createGoal({ draft: goal("r10-a2") }, { max_active: 4 });
  const goalA2 = String(second.goal["goal_id"]);
  expect({ a: seenA, b: seenB }).toEqual({ a: [goalA1, goalA2], b: [] });

  const own = await storeB.createGoal({ draft: goal("r10-b1") }, { max_active: 4 });
  expect({ a: seenA, b: seenB }).toEqual({ a: [goalA1, goalA2], b: [String(own.goal["goal_id"])] });
  // The wire payload names the tenant first; a goal id never travels without one.
  expect(bus.sent).toEqual([
    ["goal_events", `tenant-a\t${goalA1}`],
    ["goal_events", `tenant-a\t${goalA2}`],
    ["goal_events", `tenant-b\t${String(own.goal["goal_id"])}`],
  ]);
  await dropped;
});

it("R10-07/R11-08 a tenantless legacy payload is dropped on the shared channel, scoped payloads still deliver", async () => {
  const bus = new Bus();
  const db = new Db(bus);
  const firstA = new Probe(bus);
  const firstB = new Probe(bus);
  const storeA = await bind(db, { tenant_id: "tenant-a", data_dir: tmp("r11-a"), host_id: "host-a" }, firstA, undefined);
  const storeB = await bind(db, { tenant_id: "tenant-b", data_dir: tmp("r11-b"), host_id: "host-b" }, firstB, undefined);
  const seenA: Array<string | undefined> = [];
  const seenB: Array<string | undefined> = [];
  await storeA.subscribe("goal_events", (goalId) => {
    seenA.push(goalId);
  });
  await storeB.subscribe("goal_events", (goalId) => {
    seenB.push(goalId);
  });
  // A mixed-version publisher still sends bare goal ids with no tenant tab.
  // Neither tenant may act on an unscoped goal id; polling catches up safely.
  firstA.receive("goal_events", GOAL);
  firstB.receive("goal_events", GOAL);
  expect({ a: seenA, b: seenB }).toEqual({ a: [], b: [] });
  // Scoped payloads still reach exactly their own tenant.
  firstA.receive("goal_events", `tenant-a\t${GOAL}`);
  expect({ a: seenA, b: seenB }).toEqual({ a: [GOAL], b: [] });
  firstB.receive("goal_events", `tenant-b\t${GOAL}`);
  expect({ a: seenA, b: seenB }).toEqual({ a: [GOAL], b: [GOAL] });
});

it("R10-07 a listen client whose end() never settles holds neither the next reconnect nor shutdown", async () => {
  const bus = new Bus();
  const created: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe(bus);
    created.push(probe);
    return probe;
  };
  const first = factory();
  first.hangEnd = true;
  const store = await bind(new Db(bus), { tenant_id: "default", data_dir: tmp("r10-hang"), host_id: "host-a" }, first, { factory });
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>("src/infra/store/postgres.ts", "disposePostgres");
  await store.subscribe("goal_events", () => undefined);
  const dropped = first.fireEnd();
  void dropped.catch(() => undefined);
  // The replacement is listening, but recovery is still waiting on first.end().
  await until(() => created[1]?.sql.includes("LISTEN commands_ready"), "no replacement listened");
  const lost = created[1]?.fireEnd();
  void lost?.catch(() => undefined);
  await until(() => created[2]?.sql.includes("LISTEN commands_ready"), "recovery stayed blocked on the dead client");
  const started = performance.now();
  const outcome = await take(disposePostgres(store), 1500);
  const elapsed = performance.now() - started;
  expect(outcome).toBe("settled");
  expect(elapsed).toBeLessThan(500);
  await Promise.all([dropped, lost]);
  expect(first.ended).toBe(1);
});

it("R10-07 a first LISTEN that fails rejects the subscribe, leaves no listener behind, and still starts recovery", async () => {
  const bus = new Bus();
  const created: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe(bus);
    created.push(probe);
    return probe;
  };
  const first = factory();
  first.refuseListen = true;
  const store = await bind(new Db(bus), { tenant_id: "default", data_dir: tmp("r10-first"), host_id: "host-a" }, first, { factory });
  const refused: Array<string | undefined> = [];
  // R11-05: the caller sees StoreUnavailable, never the raw driver text.
  await expect(store.subscribe("goal_events", (goalId) => {
    refused.push(goalId);
  })).rejects.toMatchObject({ name: "StoreUnavailable" });
  await until(() => created[1]?.sql.includes("LISTEN commands_ready"), "a failed first LISTEN never started recovery");
  // The caller got a rejection and no unsubscribe, so nothing of it may stay registered.
  created[1]?.receive("goal_events", `default\t${GOAL}`);
  expect(refused).toEqual([]);
  // A retry needs no second LISTEN: the recovered client already listens.
  const seen: Array<string | undefined> = [];
  const unsubscribe = await store.subscribe("goal_events", (goalId) => {
    seen.push(goalId);
  });
  expect(created[1]?.sql.filter((sql) => sql.startsWith("LISTEN"))).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  created[1]?.receive("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
  // A payload of another tenant is dropped, even for the same goal id.
  created[1]?.receive("goal_events", `tenant-b\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
  unsubscribe();
  created[1]?.receive("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
});

const pgState = vi.hoisted(() => {
  class Client {
    index = 0;
    endCalls = 0;

    on(): void {
      return undefined;
    }

    async connect(): Promise<void> {
      return undefined;
    }

    async query(sql: string): Promise<{ rows: Rows }> {
      if (sql.includes("schema_migrations")) return { rows: pgState.files };
      if (sql.includes("has_table_privilege")) return { rows: [{ can_mutate: false }] };
      return { rows: [] };
    }

    end(): Promise<void> {
      this.endCalls += 1;
      // start() opens the main client first and the listener second.
      if (this.index === 1) return new Promise(() => undefined);
      return Promise.resolve();
    }
  }
  return { files: [] as Rows, Client, opened: [] as Client[] };
});

vi.mock("pg", () => ({
  default: {
    Client: class extends pgState.Client {
      constructor(options: unknown) {
        super();
        void options;
        this.index = pgState.opened.length;
        pgState.opened.push(this);
      }
    },
  },
}));

it("R10-07 dispose does not wait forever on a started listener whose end() never settles", async () => {
  const { listMigrationFiles } = await importAllOrFail<{
    listMigrationFiles(dir: string): { version: number; sha256: string }[];
  }>("src/infra/store/index.ts", ["listMigrationFiles"]);
  const { EventStoreFactory } = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): Store & { start(): Promise<void>; dispose(): Promise<void> } };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  pgState.files = listMigrationFiles(repoPath("migrations"));
  pgState.opened = [];
  const store = EventStoreFactory.create("postgres", {
    database_url: "postgres://app@127.0.0.1:1/cimedic",
    tenant_id: "default",
    data_dir: tmp("r10-dispose"),
    host_id: "r10-host",
  });
  await store.start();
  await store.subscribe("goal_events", () => undefined);
  const listener = pgState.opened[1];
  expect(listener?.endCalls).toBe(0);
  const started = performance.now();
  const outcome = await take(store.dispose(), 1500);
  const elapsed = performance.now() - started;
  expect(outcome).toBe("settled");
  expect(elapsed).toBeLessThan(500);
  expect(listener?.endCalls).toBe(1);
  // A second dispose is idle.
  await take(store.dispose(), 1500);
  expect(listener?.endCalls).toBe(1);
});
