// R11-01: listKillPending discovers a committed kill on Goal B while an
// unrelated acquireLease(Goal A) is still waiting on Goal A's row lock on the
// main serialized connection. Kill polling must not queue behind that lock:
// it runs on its own bounded pool lane and answers while the lease wait is
// still open.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL_A = "g_01JD00000000000000000000A1";
const GOAL_B = "g_01JD00000000000000000000B2";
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

interface PgStore {
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  listKillPending(): Promise<string[]>;
}

/** One pooled session. A statement the test has not answered stays open. */
class Session {
  readonly calls: Call[] = [];
  handler: Answer = () => undefined;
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
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

function goalRow(id: string): Record<string, unknown> {
  return {
    id, tenant_id: "default", state: "working", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: "ab".repeat(32), kill_requested: id === GOAL_B,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

/** A row-lock wait the test settles by hand, mimicking a server that has not answered. */
function unanswered(): { rows: Promise<Rows>; answer(rows: Rows): void } {
  let answer: (rows: Rows) => void = () => undefined;
  const rows = new Promise<Rows>((resolve) => {
    answer = resolve;
  });
  return { rows, answer };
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

async function open(main: Session, bypass: Session): Promise<PgStore> {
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
  const bypassLease = createLeasePool([bypass]);
  const idle = createLeasePool([new Session("idle")]);
  const store = {} as PgStore;
  bindPostgres(store, main, {
    tenant_id: "default", data_dir: tmp("r11-01"), host_id: "host-a",
  }, undefined, undefined, {
    lease: (kind) => (kind === "bypass" ? bypassLease() : idle()),
  });
  return store;
}

it("R11-01 listKillPending returns Goal B while acquireLease(Goal A) is still waiting on Goal A's row lock", async () => {
  const main = new Session("main");
  const bypass = new Session("bypass");
  const lockWait = unanswered();
  main.handler = (sql) => {
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return lockWait.rows;
    return undefined;
  };
  // Goal B's kill is already committed; the polling lane can see it at once.
  bypass.handler = (sql) => {
    if (sql.includes("kill_requested") && sql.includes("FROM goals g")) return [{ id: GOAL_B }];
    return undefined;
  };
  const store = await open(main, bypass);

  const leaseWait = store.acquireLease(GOAL_A, "h1", 60_000).then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  await until(() => main.calls.some((call) => call.sql.includes("FOR UPDATE")), "the Goal A lock wait did not start");

  const started = performance.now();
  const pending = store.listKillPending().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending,
    new Promise<{ ok: false; error: string }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: "slow" }), 1000);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  const elapsed = performance.now() - started;
  expect(outcome).toEqual({ ok: true, value: [GOAL_B] });
  expect(elapsed).toBeLessThan(1000);
  // The lease wait is still open: the poll did not wait for it, and did not end it.
  expect(main.calls.some((call) => call.sql.includes("INSERT INTO goal_leases"))).toBe(false);

  lockWait.answer([goalRow(GOAL_A)]);
  expect(await leaseWait).toEqual({ ok: true, value: { epoch: 1 } });
});
