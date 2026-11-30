// R10cont-01: a statement that lost its race, a cancel that outlived its
// budget, and a ROLLBACK nobody waits for any more can all fail after the
// engine moved on. A driver answers them once the evicted session's socket is
// gone. None of these rejections may be left unhandled, and none may get its
// handler a tick late. Node ends a host on its first unhandled rejection, and
// nothing in src/ listens for one.
import { afterEach, expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const LEASE = { holder: "h1", epoch: 1 };
const tmp = useTmpDirs();

afterEach(() => {
  vi.restoreAllMocks();
});

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

interface ReleaseNote {
  client: Session;
  reason: unknown;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

type Answer = (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined;

interface GoalTx {
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
}

interface PgStore {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<unknown>,
    opts?: { signal?: AbortSignal },
  ): Promise<unknown>;
}

/** One pooled session. It tracks what the server would still be running on it. */
class Session {
  readonly calls: Call[] = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  handler: Answer = () => undefined;
  endCalls = 0;
  destroyed = 0;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string, readonly pid: number) {}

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
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: this.pid }] };
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return { rows: [goalRow()] };
    if (sql.includes("goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: TASK }] };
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

function taskBody(): Record<string, unknown> {
  return { id: TASK, role: "worker", objective: "do the task", scope_globs: ["src/**"] };
}

/**
 * A statement the server has not answered. Only the test settles it. The
 * engine never sees this promise: it awaits the session's query(), so this
 * catch keeps the double itself from ever being the unhandled rejection.
 */
function unanswered(): { rows: Promise<Rows>; fail(error: Error): void } {
  let fail: (error: Error) => void = () => undefined;
  const rows = new Promise<Rows>((_resolve, reject) => {
    fail = reject;
  });
  void rows.catch(() => undefined);
  return { rows, fail };
}

/** What the driver reports for a query that was running on a socket the engine destroyed. */
function socketClosed(what: string): Error {
  return Object.assign(new Error(`${what}: connection terminated`), { code: "ECONNRESET" });
}

/** The server's answer to pg_cancel_backend: the statement fails with 57014. */
function confirmsCancel(statement: { fail(error: Error): void }): Answer {
  return (sql) => {
    if (!sql.includes("pg_cancel_backend")) return undefined;
    statement.fail(Object.assign(new Error("canceling statement due to user request"), { code: "57014" }));
    return [{ cancelled: true }];
  };
}

function isTaskRow(sql: string): boolean {
  return sql.includes("FROM tasks") && sql.includes("FOR UPDATE");
}

function startedTaskRow(session: Session): boolean {
  return session.calls.some((call) => isTaskRow(call.sql));
}

function messageOf(reason: unknown): string {
  return reason instanceof Error ? reason.message : "";
}

/**
 * The engine reads its cancel budget from performance.now(). Held still, the
 * budget cannot run out before the case spends it, however loaded the host is.
 * afterEach restores the real clock.
 */
function holdClock(): { spend(ms: number): void } {
  let now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  return {
    spend(ms) {
      now += ms;
    },
  };
}

/**
 * Runs `run`, then lets Node report every rejection that was left unhandled
 * and every rejection that only got its handler a tick late. Vitest reports
 * an unhandled rejection itself only when no other listener exists, so this
 * assertion is the one detector while these listeners are on.
 */
async function observe(run: () => Promise<void>): Promise<{ unhandled: unknown[]; late: string[] }> {
  const unhandled: unknown[] = [];
  const late: string[] = [];
  const onUnhandled = (error: unknown): void => {
    unhandled.push(error);
  };
  const onWarning = (warning: { name?: string }): void => {
    if (warning.name === "PromiseRejectionHandledWarning") late.push(String(warning.name));
  };
  process.on("unhandledRejection", onUnhandled);
  process.on("warning", onWarning);
  try {
    await run();
    // Node reports a rejection once the tick that left it without a handler has ended.
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    return { unhandled, late };
  } finally {
    process.off("unhandledRejection", onUnhandled);
    process.off("warning", onWarning);
  }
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

/** Two pools, as the open path wires them: one general session, one cancel session. */
async function open(general: Session, cancel: Session): Promise<{ store: PgStore; releases: ReleaseNote[] }> {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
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
  const releases: ReleaseNote[] = [];
  const watch = (lease: () => Promise<Held>): (() => Promise<Held>) => async () => {
    const held = await lease();
    return {
      client: held.client,
      release(reason?: unknown) {
        releases.push({ client: held.client, reason });
        held.release(reason);
      },
    };
  };
  const generalLease = watch(createLeasePool([general]));
  const cancelLease = watch(createLeasePool([cancel]));
  const store = {} as PgStore;
  bindPostgres(store, new Session("main", 1), {
    tenant_id: "default", data_dir: tmp("r10cont-b01"), host_id: "host-a",
  }, undefined, undefined, {
    lease: (kind) => (kind === "cancel" || kind === "bypass" ? cancelLease() : generalLease()),
  });
  return { store, releases };
}

/** One transaction that waits on the task row until its signal aborts. Its outcome is always handled. */
function startWait(store: PgStore): { abort(): void; outcome: Promise<unknown> } {
  const controller = new AbortController();
  const outcome = store.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.upsertTaskProjection(taskBody());
    return "wrote";
  }, { signal: controller.signal }).then(() => "returned", (error: unknown) => error);
  return { abort: () => controller.abort(), outcome };
}

function reasons(releases: readonly ReleaseNote[], client: Session): string[] {
  return releases.filter((note) => note.client === client).map((note) => messageOf(note.reason));
}

it("R10cont-01 a confirmed cancel whose statement fails at once leaves no unhandled rejection", async () => {
  const general = new Session("pooled", 42);
  const cancel = new Session("cancel", 7);
  const statement = unanswered();
  general.handler = (sql) => (isTaskRow(sql) ? statement.rows : undefined);
  cancel.handler = confirmsCancel(statement);
  const { store, releases } = await open(general, cancel);
  const run = startWait(store);
  await until(() => startedTaskRow(general), "the task-row wait did not start");
  const seen = await observe(async () => {
    run.abort();
    expect(await run.outcome).toMatchObject({ name: "Aborted" });
  });
  expect(seen).toEqual({ unhandled: [], late: [] });
  // The cancel was confirmed and ROLLBACK answered, so the session goes back to the pool.
  expect(general.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(general.destroyed).toBe(0);
  expect(reasons(releases, general)).toEqual(["Aborted"]);
});

for (const answer of ["refused", "unanswered", "confirmed"] as const) {
  it(`R10cont-01 a ${answer} cancel leaves the wait running: the evicted sessions fail later and nothing is left unhandled`, async () => {
    holdClock();
    const general = new Session("pooled", 42);
    const cancel = new Session("cancel", 7);
    const statement = unanswered();
    const request = unanswered();
    general.handler = (sql) => (isTaskRow(sql) ? statement.rows : undefined);
    cancel.handler = (sql) => {
      if (!sql.includes("pg_cancel_backend")) return undefined;
      // Confirmed or not, this server does not end the wait inside the budget.
      if (answer === "refused") return [{ cancelled: false }];
      if (answer === "unanswered") return request.rows;
      return [{ cancelled: true }];
    };
    const { store, releases } = await open(general, cancel);
    const run = startWait(store);
    await until(() => startedTaskRow(general), "the task-row wait did not start");
    const seen = await observe(async () => {
      run.abort();
      expect(await run.outcome).toMatchObject({ name: "Aborted" });
      // The driver fails whatever the destroyed sockets were still running.
      statement.fail(socketClosed("task-row wait"));
      request.fail(socketClosed("pg_cancel_backend"));
    });
    expect(seen).toEqual({ unhandled: [], late: [] });
    // An evicted session is never asked to roll back.
    expect(general.calls.some((call) => call.sql === "ROLLBACK")).toBe(false);
    expect(general.destroyed).toBeGreaterThan(0);
    expect(reasons(releases, general)).toEqual(["aborted_evict"]);
    // Only a cancel that never answered loses its session together with the general one.
    const timedOut = answer === "unanswered";
    expect(cancel.destroyed > 0).toBe(timedOut);
    expect(reasons(releases, cancel)).toEqual(timedOut ? ["cancel_timeout_evict"] : [""]);
  });
}

it("R10cont-01 a ROLLBACK that outlives the cancel budget evicts the session, and its late failure stays handled", async () => {
  holdClock();
  const general = new Session("pooled", 42);
  const cancel = new Session("cancel", 7);
  const statement = unanswered();
  const rollback = unanswered();
  general.handler = (sql) => {
    if (sql === "ROLLBACK") return rollback.rows;
    if (isTaskRow(sql)) return statement.rows;
    return undefined;
  };
  cancel.handler = confirmsCancel(statement);
  const { store, releases } = await open(general, cancel);
  const run = startWait(store);
  await until(() => startedTaskRow(general), "the task-row wait did not start");
  const seen = await observe(async () => {
    run.abort();
    expect(await run.outcome).toMatchObject({ name: "Aborted" });
    rollback.fail(socketClosed("ROLLBACK"));
  });
  expect(general.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(seen).toEqual({ unhandled: [], late: [] });
  expect(general.destroyed).toBeGreaterThan(0);
  expect(reasons(releases, general)).toEqual(["aborted_evict"]);
});

it("R10cont-01 a ROLLBACK dispatched as the cancel budget runs out evicts the session, and its late failure stays handled", async () => {
  const clock = holdClock();
  const general = new Session("pooled", 42);
  const cancel = new Session("cancel", 7);
  const statement = unanswered();
  const rollback = unanswered();
  general.handler = (sql) => {
    if (sql === "ROLLBACK") {
      // The session receives ROLLBACK between rollback()'s budget check and
      // its wait. A stalled host or a GC pause lands there and spends the rest.
      clock.spend(1000);
      return rollback.rows;
    }
    if (isTaskRow(sql)) return statement.rows;
    return undefined;
  };
  cancel.handler = confirmsCancel(statement);
  const { store, releases } = await open(general, cancel);
  const run = startWait(store);
  await until(() => startedTaskRow(general), "the task-row wait did not start");
  const seen = await observe(async () => {
    run.abort();
    expect(await run.outcome).toMatchObject({ name: "Aborted" });
    rollback.fail(socketClosed("ROLLBACK"));
  });
  expect(general.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(seen).toEqual({ unhandled: [], late: [] });
  expect(general.destroyed).toBeGreaterThan(0);
  expect(reasons(releases, general)).toEqual(["aborted_evict"]);
});
