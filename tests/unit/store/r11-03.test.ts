// R11-03: beginSpawn and assertCommandLive({ lock: true }) must honor the
// caller's AbortSignal on BOTH backends. A pre-aborted signal and an abort
// while waiting on the Goal lock both reject with Aborted, write zero spawn
// intents, and return zero { ok: true } authorizations.
import { expect, it } from "vitest";
import { newTask, receivedDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const TOKEN = "tok";
const NOW = "2026-11-28T00:00:00.000Z";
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

interface SpawnStore {
  beginSpawn(outboxId: string, token: string, opts?: { signal?: AbortSignal }): Promise<{ ok: boolean; reason?: string }>;
  assertCommandLive(
    outboxId: string,
    token: string,
    opts?: { lock?: boolean; signal?: AbortSignal },
  ): Promise<{ live: boolean }>;
}

class Session {
  readonly calls: Call[] = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  handler: Answer = () => undefined;
  destroyed = 0;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string, readonly pid: number) {}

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
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: this.pid }] };
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "working", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: "ab".repeat(32), kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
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

function confirmsCancel(statement: { fail(error: Error): void }): Answer {
  return (sql) => {
    if (!sql.includes("pg_cancel_backend")) return undefined;
    statement.fail(Object.assign(new Error("canceling statement due to user request"), { code: "57014" }));
    return [{ cancelled: true }];
  };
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

async function openPg(main: Session, general: Session, cancel: Session): Promise<SpawnStore> {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const bindPostgres = await importOrFail<
    (
      store: SpawnStore,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const generalLease = createLeasePool([general]);
  const cancelLease = createLeasePool([cancel]);
  const store = {} as SpawnStore;
  bindPostgres(store, main, {
    tenant_id: "default", data_dir: tmp("r11-03"), host_id: "host-a",
  }, undefined, undefined, {
    lease: (kind) => (kind === "cancel" || kind === "bypass" ? cancelLease() : generalLease()),
  });
  return store;
}

function isGoalLock(sql: string): boolean {
  return sql.includes("FROM goals") && sql.includes("FOR UPDATE") && !sql.includes("NOWAIT");
}

function isShareLock(sql: string): boolean {
  return sql.includes("FROM goals") && sql.includes("FOR SHARE");
}

it("R11-03 postgres: a pre-aborted beginSpawn rejects Aborted and writes no spawn intent", async () => {
  const general = new Session("pooled", 42);
  const store = await openPg(new Session("main", 1), general, new Session("cancel", 7));
  const controller = new AbortController();
  controller.abort();
  const outcome = await take(store.beginSpawn(OUTBOX, TOKEN, { signal: controller.signal }), 1000);
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(general.calls.some((call) => call.sql.includes("spawn_intent_at = clock_timestamp()"))).toBe(false);
});

it("R11-03 postgres: an abort while beginSpawn waits on the Goal lock rejects Aborted with zero spawn intents", async () => {
  const general = new Session("pooled", 42);
  const cancel = new Session("cancel", 7);
  const lockWait = unanswered();
  general.handler = (sql) => {
    if (isGoalLock(sql)) return lockWait.rows;
    if (sql.includes("FROM goals")) return [goalRow()];
    return undefined;
  };
  cancel.handler = confirmsCancel(lockWait);
  const store = await openPg(new Session("main", 1), general, cancel);
  const controller = new AbortController();
  const outcome = store.beginSpawn(OUTBOX, TOKEN, { signal: controller.signal }).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await until(() => general.calls.some((call) => isGoalLock(call.sql)), "the Goal lock wait did not start");
  controller.abort();
  const seen = await take(outcome, 2000);
  expect(seen).toMatchObject({ ok: false, error: { name: "Aborted" } });
  expect(general.calls.some((call) => call.sql.includes("spawn_intent_at = clock_timestamp()"))).toBe(false);
  expect(general.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R11-03 postgres: a pre-aborted assertCommandLive({ lock: true }) rejects Aborted before any query", async () => {
  const main = new Session("main", 1);
  const store = await openPg(main, new Session("pooled", 42), new Session("cancel", 7));
  const controller = new AbortController();
  controller.abort();
  const outcome = await take(store.assertCommandLive(OUTBOX, TOKEN, { lock: true, signal: controller.signal }), 1000);
  expect(outcome).toMatchObject({ name: "Aborted" });
  expect(main.calls).toEqual([]);
});

it("R11-03 postgres: an abort while assertCommandLive({ lock: true }) waits on the Goal lock rejects Aborted", async () => {
  const main = new Session("main", 1);
  const cancel = new Session("cancel", 7);
  const lockWait = unanswered();
  main.handler = (sql) => (isShareLock(sql) ? lockWait.rows : undefined);
  cancel.handler = confirmsCancel(lockWait);
  const store = await openPg(main, new Session("pooled", 42), cancel);
  const controller = new AbortController();
  const outcome = store.assertCommandLive(OUTBOX, TOKEN, { lock: true, signal: controller.signal }).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await until(() => main.calls.some((call) => isShareLock(call.sql)), "the share lock wait did not start");
  controller.abort();
  const seen = await take(outcome, 2000);
  expect(seen).toMatchObject({ ok: false, error: { name: "Aborted" } });
  expect(main.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

// ---------- fake ----------

interface FakeStore extends SpawnStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
    upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
  }) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; claim_token: string }>>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
}

async function openFake(): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => Date.parse(NOW) } });
  await store.start();
  return store;
}

async function claimedStart(store: FakeStore): Promise<{ goalId: string; lease: { holder: string; epoch: number }; outbox: string; token: string }> {
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: "r11-03" }) }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const cause = String(created.events[0]?.["id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  const lease = { holder: "h1", epoch: granted.epoch };
  const task = newTask();
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskCreatedDraft(task, cause)]);
    await tx.upsertTaskProjection({
      id: task, goal_id: goalId, role: "worker", step_id: null, plan_version: 0, executor: "mock",
      objective: "fix the off-by-one", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null, result: null, failure: null,
    });
    await tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` });
  });
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  return { goalId, lease, outbox: claimed.outbox_id, token: claimed.claim_token };
}

it("R11-03 fake: a pre-aborted beginSpawn rejects Aborted and writes no spawn intent", async () => {
  const store = await openFake();
  try {
    const { outbox, token } = await claimedStart(store);
    const controller = new AbortController();
    controller.abort();
    const outcome = await take(store.beginSpawn(outbox, token, { signal: controller.signal }), 1000);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect((await store.getCommand(outbox))?.["spawn_intent_at"]).toBeNull();
  } finally {
    await store.dispose();
  }
});

it("R11-03 fake: an abort while beginSpawn waits on the Goal lock rejects Aborted with zero spawn intents", async () => {
  const store = await openFake();
  try {
    const { goalId, lease, outbox, token } = await claimedStart(store);
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const holding = store.withGoalTx(goalId, lease, async () => {
      await gate;
      return "held";
    });
    const controller = new AbortController();
    const outcome = store.beginSpawn(outbox, token, { signal: controller.signal }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    // Give beginSpawn a turn to reach the lock queue before aborting.
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    controller.abort();
    const seen = await take(outcome, 1000);
    expect(seen).toMatchObject({ ok: false, error: { name: "Aborted" } });
    expect((await store.getCommand(outbox))?.["spawn_intent_at"]).toBeNull();
    open();
    expect(await holding).toBe("held");
  } finally {
    await store.dispose();
  }
});

it("R11-03 fake: assertCommandLive({ lock: true }) honors pre-abort and mid-lock-wait abort", async () => {
  const store = await openFake();
  try {
    const { goalId, lease, outbox, token } = await claimedStart(store);
    const pre = new AbortController();
    pre.abort();
    expect(await take(store.assertCommandLive(outbox, token, { lock: true, signal: pre.signal }), 1000))
      .toMatchObject({ name: "Aborted" });

    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const holding = store.withGoalTx(goalId, lease, async () => {
      await gate;
      return "held";
    });
    const controller = new AbortController();
    const outcome = store.assertCommandLive(outbox, token, { lock: true, signal: controller.signal }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    controller.abort();
    expect(await take(outcome, 1000)).toMatchObject({ ok: false, error: { name: "Aborted" } });
    open();
    expect(await holding).toBe("held");
  } finally {
    await store.dispose();
  }
});
