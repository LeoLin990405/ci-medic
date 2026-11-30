// R12-06: entry-matrix admission runs BEFORE the duplicate/idempotency
// shortcut in completeCommand on both engines, so a W11-held worker.progress
// mix fails uniformly whether the sample is new or a duplicate. And
// relisten() keeps one end-to-end 1 s C2-NOTIFY-01 budget: a hung first
// candidate handshake fails over to a healthy endpoint inside the second.
import { expect, it } from "vitest";
import { exitedDraft, newTask, progressDraft, receivedDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const NOW = "2026-11-28T00:00:00.000Z";
const HASH = "ab".repeat(32);

type Rows = Record<string, unknown>[];

interface Result {
  ok: boolean;
  replayed?: boolean;
  reason?: string;
}

interface Store {
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<Result>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A claimed start_worker command plus the events it appends. */
class EventDb {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly events = new Map<string, Record<string, unknown>>();
  state: "running" | "done" = "running";
  last_outcome: string | null = null;
  last_params_sha256: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
    if (sql.includes("INSERT INTO events")) {
      const row: Record<string, unknown> = {
        tenant_id: params[0], goal_id: params[1], goal_seq: params[2], id: params[3], ts: params[4],
        task_id: params[5], causation_id: params[6], type: params[7], v: params[8], actor: params[9],
        payload: params[10], payload_sha256: params[11], idem_key: params[12], prev_hash: params[13],
        hash: params[14], fingerprint: params[15],
      };
      this.events.set(String(params[12]), row);
      return { rows: [] };
    }
    if (sql.includes("FROM events WHERE goal_id = $1 AND idem_key = $2")) {
      const row = this.events.get(String(params[1]));
      return { rows: row === undefined ? [] : [row] };
    }
    if (sql.includes("SET state = 'done'")) {
      this.state = "done";
      this.last_outcome = "complete";
      this.last_params_sha256 = text(params[1]);
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: NOW }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }

  private commandRow(): Record<string, unknown> {
    const running = this.state === "running";
    return {
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
      claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
      last_error: null, error_code: null, last_outcome: this.last_outcome,
      last_params_sha256: this.last_params_sha256, last_claim_token: null,
      idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: running,
    };
  }
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "working", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 1, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

async function openPg(db: EventDb): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: EventDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts", "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r12-06"), host_id: "host-a" });
  return store;
}

it("R12-06 postgres: a duplicate worker.progress in a completeCommand mix is admitted by the matrix first", async () => {
  const db = new EventDb();
  const store = await openPg(db);
  const bound = { task: TASK, outbox: OUTBOX, cause: CAUSE };
  const progress = progressDraft(bound, 1);
  // The sample was legitimately appended earlier (appendCommandEvents allows it).
  await store.appendCommandEvents(OUTBOX, TOKEN, [progress]);
  // W11 hold: completeCommand must reject the held type uniformly — the
  // duplicate shortcut may not smuggle it past the entry matrix.
  await expect(store.completeCommand(OUTBOX, TOKEN, [progress, exitedDraft(bound, "exited")]))
    .rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(db.state).toBe("running");
  expect(db.calls.some((call) => call.sql.includes("SET state = 'done'"))).toBe(false);
});

interface FakeStore extends Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
    upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
  }) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; claim_token: string }>>;
  getCommand(outboxId: string): Promise<{ state: string } | null>;
}

it("R12-06 fake: a duplicate worker.progress in a completeCommand mix is admitted by the matrix first", async () => {
  const factory = await importOrFail<{ create(kind: string, config: unknown): FakeStore }>(
    "src/infra/store/index.ts", "EventStoreFactory",
  );
  const store = factory.create("fake", { clock: { now: () => Date.parse(NOW) } });
  await store.start();
  try {
    const created = await store.createGoal({ draft: receivedDraft({ externalRef: "r12-06" }) }, { max_active: 8 });
    const goalId = String(created.goal["goal_id"]);
    const cause = String(created.events[0]?.["id"]);
    const granted = await store.acquireLease(goalId, "h1", 60_000);
    if (granted === null) throw new Error("lease missing");
    const task = newTask();
    await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, async (tx) => {
      await tx.appendEvents([taskCreatedDraft(task, cause)]);
      await tx.upsertTaskProjection({
        id: task, goal_id: goalId, role: "worker", step_id: null, plan_version: 0, executor: "mock",
        objective: "fix the off-by-one", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null, result: null, failure: null,
      });
      await tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` });
    });
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
    if (claimed === undefined) throw new Error("claim missing");
    const bound = { task, outbox: claimed.outbox_id, cause };
    const progress = progressDraft(bound, 1);
    await store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [progress]);
    await expect(store.completeCommand(claimed.outbox_id, claimed.claim_token, [progress, exitedDraft(bound, "exited")]))
      .rejects.toMatchObject({ name: "EntryNotAllowed" });
    expect((await store.getCommand(claimed.outbox_id))?.state).toBe("running");
  } finally {
    await store.dispose();
  }
});

// ---------- relisten end-to-end budget ----------

interface PgStore {
  subscribe(channel: "goal_events" | "commands_ready", onSignal: (goalId?: string) => void): Promise<() => void>;
}

class Probe {
  readonly sql: string[] = [];
  hangConnect = false;
  refuseListen = false;
  private readonly handlers = new Map<string, (message?: { channel?: string; payload?: string }) => void>();

  on(event: string, listener: (message?: { channel?: string; payload?: string }) => void): void {
    this.handlers.set(event, listener);
  }

  removeAllListeners(event?: string): void {
    if (event === undefined) this.handlers.clear();
    else this.handlers.delete(event);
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
    return Promise.resolve();
  }

  receive(channel: string, payload: string): void {
    this.handlers.get("notification")?.({ channel, payload });
  }
}

async function until(ok: () => boolean, message: string, ms = 900): Promise<void> {
  const started = performance.now();
  while (!ok()) {
    if (performance.now() - started > ms) throw new Error(message);
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
}

it("R12-06 a hung first-candidate handshake fails over to a healthy listener inside one second", async () => {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: { query(sql: string): Promise<{ rows: Rows }> }, config: unknown, hooks: undefined, listen: Probe, lane: undefined, host: { factory: () => Probe }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const created: Probe[] = [];
  const factory = (): Probe => {
    const probe = new Probe();
    // The first recovery candidate's handshake never answers; the second is healthy.
    probe.hangConnect = created.length === 0;
    created.push(probe);
    return probe;
  };
  const initial = new Probe();
  initial.refuseListen = true;
  const store = {} as PgStore;
  bindPostgres(store, { async query() { return { rows: [] }; } }, {
    tenant_id: "default", data_dir: tmp("r12-06-listen"), host_id: "host-a",
  }, undefined, initial, undefined, { factory });

  const started = performance.now();
  await expect(store.subscribe("goal_events", () => undefined)).rejects.toMatchObject({ name: "StoreUnavailable" });
  await until(() => created[1]?.sql.includes("LISTEN commands_ready") === true, "no healthy replacement listened within the budget");
  expect(performance.now() - started).toBeLessThan(1000);

  const seen: Array<string | undefined> = [];
  await store.subscribe("goal_events", (goalId) => { seen.push(goalId); });
  created[1]?.receive("goal_events", `default\t${GOAL}`);
  expect(seen).toEqual([GOAL]);
});
