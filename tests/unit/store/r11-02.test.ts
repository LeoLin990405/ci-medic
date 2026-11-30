// R11-02: a half-open dedicated connection must not wedge the stop path.
// Stop-lane queries and error-path ROLLBACKs get a client-side deadline; when
// it fires the session is evicted and destroyed, and the pool hands the next
// claim a fresh healthy connection. A half-open LISTEN setup fails over inside
// the C2-NOTIFY-01 one-second recovery budget. A pre-aborted caller signal
// stops a stop claim before it touches the stop connection.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const LEASE = { holder: "h1", epoch: 1 };
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

type Answer = (sql: string, params: readonly unknown[]) => Rows | Promise<Rows> | undefined;

interface Claimed {
  outbox_id: string;
  claim_token: string;
  kind: string;
}

interface PgStore {
  claimCommands(
    query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number },
    opts?: { signal?: { readonly aborted: boolean } },
  ): Promise<Claimed[]>;
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: unknown) => Promise<T>,
  ): Promise<T>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: (goalId?: string) => void): Promise<() => void>;
}

class Session {
  readonly calls: Call[] = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  handler: Answer = () => undefined;
  destroyed = 0;
  endCalls = 0;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.endCalls += 1;
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
    if (sql.includes("goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }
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

function stopRow(): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, kind: "stop_worker", task_id: TASK, attempts: 0, slot_held: false,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK}`,
    rearm_count: 0, spawn_intent_at: null, spawn_host: null, kill_requested: false,
  };
}

/** A statement the server never answers. Only the test settles it. */
function unanswered(): { rows: Promise<Rows>; fail(error: Error): void } {
  let fail: (error: Error) => void = () => undefined;
  const rows = new Promise<Rows>((_resolve, reject) => {
    fail = reject;
  });
  void rows.catch(() => undefined);
  return { rows, fail };
}

function socketClosed(what: string): Error {
  return Object.assign(new Error(`${what}: connection terminated`), { code: "ECONNRESET" });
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

async function until(ready: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(label);
}

const CONFIG = { tenant_id: "default", data_dir: tmp("r11-02"), host_id: "host-a" };

async function bindWith(
  main: Session,
  lease: (kind: Kind) => Promise<Held>,
): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, main, CONFIG, undefined, undefined, { lease });
  return store;
}

it("R11-02 a half-open stop connection is evicted on the query deadline and the next claim gets a fresh one", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const hung = new Session("stop-hung");
  const healthy = new Session("stop-healthy");
  const begin = unanswered();
  hung.handler = (sql) => (sql === "BEGIN" ? begin.rows : undefined);
  healthy.handler = (sql) => (sql.includes("SKIP LOCKED") ? [stopRow()] : undefined);
  const stopLease = createLeasePool([hung], { spawn: async () => healthy });
  const generalLease = createLeasePool([new Session("general")]);
  const store = await bindWith(new Session("main"), (kind) => (kind === "stop" ? stopLease() : generalLease()));

  const query = { holder: "a", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 };
  const first = await take(store.claimCommands(query), 2500);
  expect(first).toMatchObject({ name: "StoreUnavailable" });
  expect(hung.destroyed).toBeGreaterThan(0);

  const started = performance.now();
  const second = await take(store.claimCommands(query), 1500);
  expect(Array.isArray(second)).toBe(true);
  expect((second as Claimed[]).map((row) => row.outbox_id)).toEqual([OUTBOX]);
  expect(performance.now() - started).toBeLessThan(1500);
  expect(healthy.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(true);
  begin.fail(socketClosed("BEGIN"));
});

it("R11-02 an error-path ROLLBACK that never answers evicts the session inside the budget", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const hung = new Session("general-hung");
  const healthy = new Session("general-healthy");
  const rollback = unanswered();
  hung.handler = (sql) => (sql === "ROLLBACK" ? rollback.rows : undefined);
  const generalLease = createLeasePool([hung], { spawn: async () => healthy });
  const store = await bindWith(new Session("main"), () => generalLease());

  const started = performance.now();
  const outcome = await take(store.withGoalTx(GOAL, LEASE, async () => {
    throw new Error("boom");
  }), 2000);
  expect(outcome).toMatchObject({ message: "boom" });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(hung.destroyed).toBeGreaterThan(0);

  const again = await take(store.withGoalTx(GOAL, LEASE, async () => "ok"), 1500);
  expect(again).toBe("ok");
  expect(healthy.calls.some((call) => call.sql === "COMMIT")).toBe(true);
  rollback.fail(socketClosed("ROLLBACK"));
});

it("R11-02 a pre-aborted signal refuses a stop claim before the stop connection is queried", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const stop = new Session("stop");
  stop.handler = (sql) => (sql.includes("SKIP LOCKED") ? [stopRow()] : undefined);
  const stopLease = createLeasePool([stop]);
  const generalLease = createLeasePool([new Session("general")]);
  const store = await bindWith(new Session("main"), (kind) => (kind === "stop" ? stopLease() : generalLease()));
  const controller = new AbortController();
  controller.abort();
  const outcome = await take(
    store.claimCommands({ holder: "a", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 }, { signal: controller.signal }),
    1000,
  );
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(stop.calls).toEqual([]);
});

// ---------- half-open LISTEN setup ----------

type Signal = (goalId?: string) => void;

class ListenProbe {
  readonly sql: string[] = [];
  hangListen = false;
  private readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  async connect(): Promise<void> {
    return undefined;
  }

  async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (sql.startsWith("LISTEN") && this.hangListen) {
      this.hangListen = false;
      return new Promise(() => undefined);
    }
    return { rows: [] };
  }

  async end(): Promise<void> {
    return undefined;
  }

  receive(channel: string, payload: string): void {
    this.handlers.get("notification")?.({ channel, payload });
  }
}

it("R11-02 a half-open LISTEN setup fails over to a healthy listener inside one second", async () => {
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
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
    created.push(probe);
    return probe;
  };
  const first = factory();
  first.hangListen = true;
  const store = {} as PgStore;
  bindPostgres(store, { async query() { return { rows: [] }; } }, CONFIG, undefined, first, undefined, { factory });

  const started = performance.now();
  const outcome = await take(store.subscribe("goal_events", () => undefined), 900);
  expect(outcome).not.toBe("slow");
  await until(() => created[1]?.sql.includes("LISTEN commands_ready") === true, "no healthy replacement listened");
  const seen: Array<string | undefined> = [];
  await store.subscribe("goal_events", (goalId) => {
    seen.push(goalId);
  });
  created[1]?.receive("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
  expect(performance.now() - started).toBeLessThan(1000);
});

// ---------- recovery handover window ----------

class HandoverProbe {
  readonly sql: string[] = [];
  refuseListen = false;
  hangEnd = false;
  private readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  removeAllListeners(event?: string): void {
    if (event === undefined) this.handlers.clear();
    else this.handlers.delete(event);
  }

  async connect(): Promise<void> {
    return undefined;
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
    if (this.hangEnd) return new Promise(() => undefined);
    return Promise.resolve();
  }

  receive(channel: string, payload: string): void {
    this.handlers.get("notification")?.({ channel, payload });
  }
}

it("R11-02 a subscribe during the recovery handover does not re-LISTEN on the replacement", async () => {
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: { query(sql: string): Promise<{ rows: Rows }> },
      config: unknown,
      hooks: undefined,
      listen: HandoverProbe,
      lane: undefined,
      host: { factory: () => HandoverProbe },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const created: HandoverProbe[] = [];
  const factory = (): HandoverProbe => {
    const probe = new HandoverProbe();
    created.push(probe);
    return probe;
  };
  const first = factory();
  first.refuseListen = true;
  // The dead socket closes slowly, so the handover window stays open while
  // the replacement is already listening.
  first.hangEnd = true;
  const store = {} as PgStore;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r11-02-handover"), host_id: "host-a",
  }, undefined, first, undefined, { factory });
  await expect(store.subscribe("goal_events", () => undefined)).rejects.toMatchObject({ name: "StoreUnavailable" });
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (created[1]?.sql.includes("LISTEN commands_ready")) break;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  expect(created[1]?.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);

  const seen: Array<string | undefined> = [];
  const unsubscribe = await store.subscribe("goal_events", (goalId) => {
    seen.push(goalId);
  });
  expect(created[1]?.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  created[1]?.receive("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
  unsubscribe();
});
