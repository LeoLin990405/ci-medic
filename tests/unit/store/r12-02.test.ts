// R12-02: bypass kill queries (listKillPending, requestKill) carry an
// end-to-end client deadline, AbortSignal and eviction, not just a bounded
// borrow. Non-stop and mixed-fallback claims forward opts.signal in Postgres;
// the fake claim/complete bindings forward it too.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { receivedDraft, startPayload } from "../../helpers/c2/builders.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const KILL = `kill-${"a".repeat(32)}`;
const REQUEST = "r_01JD00000000000000000000R1";
const CAUSE = "e_01JD00000000000000000000E1";
const BASE = Date.parse("2026-11-29T00:00:00.000Z");
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type Kind = "general" | "bypass" | "stop" | "cancel";
type Answer = (sql: string, params: readonly unknown[]) => Rows | Promise<Rows> | undefined;

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

interface Claimed {
  outbox_id: string;
  claim_token: string;
  kind: string;
}

interface PgStore {
  claimCommands(
    query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number },
    opts?: { signal?: AbortSignal },
  ): Promise<Claimed[]>;
  listKillPending(opts?: { signal?: AbortSignal }): Promise<string[]>;
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
    opts?: { signal?: AbortSignal },
  ): Promise<{ goal_ids: string[] }>;
}

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  handler: Answer = () => undefined;
  destroyed = 0;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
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

const CONFIG = { tenant_id: "default", data_dir: tmp("r12-02"), host_id: "host-a" };

async function bindWith(lease: (kind: Kind) => Promise<Held>): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown, hooks: undefined, listen: undefined, lane: { lease: (kind: Kind) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, new Session("main"), CONFIG, undefined, undefined, { lease });
  return store;
}

async function bindNoLane(): Promise<{ store: PgStore; main: Session }> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  const main = new Session("main");
  bindPostgres(store, main, CONFIG);
  return { store, main };
}

it("R12-02 a half-open bypass connection on listKillPending is evicted inside the budget and the next poll recovers", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const hung = new Session("bypass-hung");
  const healthy = new Session("bypass-healthy");
  const pending = unanswered();
  hung.handler = (sql) => (sql.includes("SELECT g.id FROM goals g") ? pending.rows : undefined);
  healthy.handler = (sql) => (sql.includes("SELECT g.id FROM goals g") ? [{ id: GOAL }] : undefined);
  const bypassLease = createLeasePool([hung], { spawn: async () => healthy });
  const generalLease = createLeasePool([new Session("general")]);
  const store = await bindWith((kind) => (kind === "bypass" ? bypassLease() : generalLease()));

  const started = performance.now();
  const first = await take(store.listKillPending(), 1600);
  expect(first).not.toBe("slow");
  expect(first).toMatchObject({ name: "StoreUnavailable" });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(hung.destroyed).toBeGreaterThan(0);

  const second = await take(store.listKillPending(), 1500);
  expect(second).toEqual([GOAL]);
  expect(healthy.calls.some((call) => call.sql.includes("SELECT g.id FROM goals g"))).toBe(true);
  pending.fail(socketClosed("kill poll"));
});

it("R12-02 a half-open bypass connection on requestKill is evicted inside the budget and the next kill commits", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const hung = new Session("bypass-hung");
  const healthy = new Session("bypass-healthy");
  const pending = unanswered();
  hung.handler = (sql) => (sql.includes("INSERT INTO kill_requests") ? pending.rows : undefined);
  healthy.handler = (sql) => {
    if (sql.includes("FROM kill_requests")) return [{ kill_id: KILL, scope: "goal", target: GOAL, actor: "operator:operator", state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }];
    if (sql.includes("SELECT clock_timestamp() AS now")) return [{ now: "2026-11-29T00:00:00.000Z" }];
    if (sql.includes("type = 'goal.received'")) return [{ id: CAUSE }];
    return undefined;
  };
  const bypassLease = createLeasePool([hung], { spawn: async () => healthy });
  const generalLease = createLeasePool([new Session("general")]);
  const store = await bindWith((kind) => (kind === "bypass" ? bypassLease() : generalLease()));
  const meta = { request_id: REQUEST, audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL } };

  const started = performance.now();
  const first = await take(store.requestKill(GOAL, "operator:operator", KILL, meta), 1600);
  expect(first).not.toBe("slow");
  expect(first).toMatchObject({ name: "StoreUnavailable" });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(hung.destroyed).toBeGreaterThan(0);

  const second = await take(store.requestKill(GOAL, "operator:operator", KILL, meta), 1500);
  expect(second).toEqual({ goal_ids: [GOAL] });
  pending.fail(socketClosed("kill insert"));
});

it("R12-02 a pre-aborted non-stop claim rejects Aborted without touching the serialized connection", async () => {
  const { store, main } = await bindNoLane();
  const controller = new AbortController();
  controller.abort();
  const outcome = await take(
    store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 }, { signal: controller.signal }),
    1000,
  );
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(main.calls).toEqual([]);
});

it("R12-02 the mixed-claim rest path forwards the caller signal to the general lane", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const stop = new Session("stop");
  stop.handler = (sql) => (sql.includes("SKIP LOCKED") ? [] : undefined);
  const general = new Session("general");
  const stopLease = createLeasePool([stop]);
  const generalLease = createLeasePool([general]);
  const controller = new AbortController();
  let generalBorrows = 0;
  const store = await bindWith(async (kind) => {
    if (kind === "stop") return stopLease();
    generalBorrows += 1;
    // The first general borrow is the fire-and-forget reap; the rest-path
    // claim is the second. Abort while it borrows: a forwarded signal must
    // stop the claim before any SQL runs on the general connection.
    if (generalBorrows >= 2) controller.abort();
    return generalLease();
  });
  const outcome = await take(
    store.claimCommands({ holder: "a", kinds: ["stop_worker", "start_worker"], limit: 1, lease_ms: 60_000 }, { signal: controller.signal }),
    1500,
  );
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(general.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(false);
});

// ---------- fake bindings ----------

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: unknown, limits: { max_active: number }): Promise<{ goal: { id: string } }>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
  }) => Promise<unknown>): Promise<unknown>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }, opts?: { signal?: AbortSignal }): Promise<Claimed[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[], opts?: { signal?: AbortSignal }): Promise<{ ok: boolean; reason?: string }>;
  getCommand(outboxId: string): Promise<{ state: string } | null>;
}

async function fakeStore(hooks?: Record<string, unknown>): Promise<FakeStore> {
  const factory = await importOrFail<{ create(kind: string, config: unknown, options?: unknown): FakeStore }>(
    "src/infra/store/index.ts", "EventStoreFactory",
  );
  const store = factory.create(
    "fake",
    { clock: { now: () => BASE }, host_id: "h1", tenant_id: "default", known_secrets: [] },
    hooks === undefined ? undefined : { hooks },
  );
  await store.start();
  return store;
}

async function claimedStop(store: FakeStore): Promise<{ goalId: string; outboxId: string; token: string }> {
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: "g-r12-02" }) }, { max_active: 10 });
  const goalId = created.goal.id;
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  let outboxId = "";
  await store.withGoalTx(goalId, { holder: "h1", epoch: lease?.epoch ?? 1 }, async (tx) => {
    const enq = await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK}`,
    });
    outboxId = enq.outbox_id;
  });
  const claimed = await store.claimCommands({ holder: "a", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  return { goalId, outboxId, token: claimed[0]?.claim_token ?? "" };
}

it("R12-02 fake claimCommands rejects a pre-aborted signal", async () => {
  const store = await fakeStore();
  await claimedStop(store);
  const controller = new AbortController();
  controller.abort();
  const outcome = await take(
    store.claimCommands({ holder: "b", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 }, { signal: controller.signal }),
    1000,
  );
  expect(outcome).toMatchObject({ name: "Aborted" });
});

it("R12-02 fake claimCommands aborts while waiting on the claim lock", async () => {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store = await fakeStore({ afterBulkheadCount: async () => { enter(); await gate; } });
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: "g-r12-02-lock" }) }, { max_active: 10 });
  const goalId = created.goal.id;
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  await store.withGoalTx(goalId, { holder: "h1", epoch: lease?.epoch ?? 1 }, async (tx) => {
    await tx.enqueueCommand({
      kind: "start_worker", task_id: TASK,
      payload: startPayload(TASK),
      idem_key: `start_worker:${TASK}`,
    });
  });
  const first = store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  await entered;
  const controller = new AbortController();
  const second = take(
    store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 }, { signal: controller.signal }),
    1500,
  );
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  controller.abort();
  expect(await second).toMatchObject({ name: "Aborted" });
  release();
  await first;
});

it("R12-02 fake completeCommand rejects a pre-aborted signal without completing", async () => {
  const store = await fakeStore();
  const { outboxId, token } = await claimedStop(store);
  const controller = new AbortController();
  controller.abort();
  const outcome = await take(store.completeCommand(outboxId, token, [], { signal: controller.signal }), 1000);
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect((await store.getCommand(outboxId))?.state).toBe("running");
});

it("R12-02 fake completeCommand aborts while the done hook is outstanding", async () => {
  let enter: () => void = () => undefined;
  let release: () => void = () => undefined;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const store = await fakeStore({ beforeCommandDone: async () => { enter(); await gate; } });
  const { outboxId, token } = await claimedStop(store);
  const controller = new AbortController();
  const pending = take(store.completeCommand(outboxId, token, [], { signal: controller.signal }), 1500);
  await entered;
  controller.abort();
  release();
  expect(await pending).toMatchObject({ name: "Aborted" });
  expect((await store.getCommand(outboxId))?.state).toBe("running");
});
