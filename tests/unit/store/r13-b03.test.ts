// R13-03: a caller abort must cover a non-empty completeCommand borrow, a
// half-open BEGIN, a goal-row lock, and an in-flight reap. Two hung listen
// candidates, including slow cleanup, must still fail over inside 1000ms.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000B1";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type Kind = "general" | "bypass" | "stop" | "cancel";

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

interface Store {
  completeCommand(
    outboxId: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
    opts?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; reason?: string }>;
  claimCommands(
    query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number },
    opts?: { signal?: AbortSignal },
  ): Promise<unknown>;
  subscribe(channel: "goal_events", onSignal: (goalId?: string) => void): Promise<() => void>;
}

class Session {
  readonly sql: string[] = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  destroyed = 0;
  ended = 0;
  hang: (sql: string) => boolean = () => false;
  private readonly rejectors: Array<(error: Error) => void> = [];
  private readonly listeners = new Map<string, () => void>();

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.ended += 1;
    const error = Object.assign(new Error("socket_closed"), { code: "ECONNRESET" });
    for (const reject of this.rejectors.splice(0)) reject(error);
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (this.hang(sql)) {
      return new Promise((_resolve, reject) => {
        this.rejectors.push(reject);
      });
    }
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 11 }] };
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    return { rows: [] };
  }
}

function config(name: string): { tenant_id: string; data_dir: string; host_id: string } {
  return { tenant_id: "default", data_dir: tmp(name), host_id: "host-a" };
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

async function bind(name: string, client: Session, lease: (kind: Kind) => Promise<Held>): Promise<Store> {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, client, config(name), undefined, undefined, { lease });
  return store;
}

const DRAFT = { type: "worker.progress", v: 1, actor: "host-a", payload: { n: 1 }, idem_key: "progress-1" };

it("R13-03 abort during a non-empty completeCommand borrow is Aborted with no writes", async () => {
  const client = new Session();
  let give: (held: Held) => void = () => undefined;
  const pending = new Promise<Held>((resolve) => {
    give = resolve;
  });
  let released = 0;
  const store = await bind("r13-03-borrow", client, () => pending);
  const controller = new AbortController();
  const job = store.completeCommand(OUTBOX, "tok", [DRAFT], { signal: controller.signal });
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  controller.abort();
  const outcome = await take(job, 700);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "Aborted" });
  give({
    client,
    release() {
      released += 1;
    },
  });
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  expect(released).toBe(1);
  expect(client.sql.some((sql) => sql === "COMMIT" || sql.includes("INSERT"))).toBe(false);
});

it("R13-03 abort during a half-open BEGIN evicts the session and writes nothing", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: () => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const client = new Session();
  client.hang = (sql) => sql === "BEGIN";
  const pool = createLeasePool([client], { spawn: async () => new Session() });
  const store = await bind("r13-03-begin", new Session(), (kind) => (kind === "general" ? pool() : pool()));
  const controller = new AbortController();
  const job = store.completeCommand(OUTBOX, "tok", [DRAFT], { signal: controller.signal });
  const started = performance.now();
  while (!client.sql.includes("BEGIN")) {
    if (performance.now() - started > 500) break;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  expect(client.sql.includes("BEGIN")).toBe(true);
  controller.abort();
  const outcome = await take(job, 800);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(client.destroyed).toBeGreaterThan(0);
  expect(client.sql.some((sql) => sql === "COMMIT" || sql.includes("INSERT"))).toBe(false);
});

it("R13-03 abort during a goal row lock is Aborted and the session is evicted", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const client = new Session();
  client.hang = (sql) => sql.includes("FROM goals") && sql.includes("FOR UPDATE") && !sql.includes("NOWAIT");
  const pool = createLeasePool([client]);
  const store = await bind("r13-03-lock", new Session(), () => pool());
  const controller = new AbortController();
  const job = store.completeCommand(OUTBOX, "tok", [DRAFT], { signal: controller.signal });
  const started = performance.now();
  while (!client.sql.some((sql) => sql.includes("FROM goals") && sql.includes("FOR UPDATE"))) {
    if (performance.now() - started > 500) break;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  controller.abort();
  const outcome = await take(job, 800);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(client.destroyed).toBeGreaterThan(0);
  expect(client.sql.some((sql) => sql === "COMMIT" || sql.includes("INSERT"))).toBe(false);
});

it("R13-03 abort during an in-flight reap is Aborted and the connection is evicted", async () => {
  const primary = new Session();
  primary.hang = (sql) => sql.includes("SELECT DISTINCT goal_id") && sql.includes("attempts >= 4");
  const store = await bind("r13-03-reap", primary, () => Promise.reject(new Error("no-pool")));
  const controller = new AbortController();
  const job = store.claimCommands({
    holder: "host-a",
    kinds: ["start_worker"],
    limit: 1,
    lease_ms: 45_000,
  }, { signal: controller.signal });
  const started = performance.now();
  while (!primary.sql.some((sql) => sql.includes("SELECT DISTINCT goal_id"))) {
    if (performance.now() - started > 500) break;
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  expect(primary.sql.some((sql) => sql.includes("attempts >= 4"))).toBe(true);
  controller.abort();
  const outcome = await take(job, 800);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(primary.destroyed).toBeGreaterThan(0);
  expect(primary.sql.some((sql) => sql === "COMMIT" || sql.includes("INSERT"))).toBe(false);
});

class ListenProbe {
  readonly sql: string[] = [];
  hangConnect = false;
  slowEnd = false;
  refuseListen = false;
  private readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  removeListener(): void {
    return undefined;
  }

  connect(): Promise<void> {
    if (this.hangConnect) return new Promise(() => undefined);
    return Promise.resolve();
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
    if (this.slowEnd) return new Promise(() => undefined);
    return Promise.resolve();
  }
}

it("R13-03 two hung listen candidates with slow cleanup fail over inside 1000ms", async () => {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: { query(sql: string): Promise<{ rows: Rows }> },
      config: unknown,
      hooks: undefined,
      listen: ListenProbe,
      lane: undefined,
      host: { factory: () => ListenProbe },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const created: ListenProbe[] = [];
  const factory = (): ListenProbe => {
    const probe = new ListenProbe();
    probe.hangConnect = created.length < 2;
    probe.slowEnd = created.length < 2;
    created.push(probe);
    return probe;
  };
  const initial = new ListenProbe();
  initial.refuseListen = true;
  const store = {} as Store;
  bindPostgres(store, { async query() { return { rows: [] }; } }, config("r13-03-listen"), undefined, initial, undefined, { factory });
  let timer: ReturnType<typeof setInterval> | undefined;
  const seen = new Promise<void>((resolve) => {
    timer = setInterval(() => {
      if (created[2]?.sql.includes("LISTEN commands_ready") === true) {
        if (timer !== undefined) clearInterval(timer);
        resolve();
      }
    }, 10);
  });
  const started = performance.now();
  try {
    await expect(store.subscribe("goal_events", () => undefined)).rejects.toMatchObject({ name: "StoreUnavailable" });
    const outcome = await take(seen, 1100);
    expect(outcome).not.toBe("slow");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(created[2]?.hangConnect).toBe(false);
  } finally {
    if (timer !== undefined) clearInterval(timer);
  }
});
