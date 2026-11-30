// R12-04: the replay digest covers the CANONICAL normalized drafts (omitted
// v defaults to 1 exactly as the write path does), and unencodable input
// fails before any digest/replay match — never a constant fallback digest
// that would let two different malformed calls replay as one.
import { expect, it } from "vitest";
import { exitedDraft, newTask, receivedDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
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
  state?: string;
  replayed?: boolean;
  reason?: string;
}

interface Store {
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<Result>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

class CommandDb {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  state: "running" | "pending" | "done" = "running";
  last_outcome: string | null = null;
  last_params_sha256: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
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
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function exitDraft(detail: string): Record<string, unknown> {
  return exitedDraft({ task: TASK, outbox: OUTBOX, cause: CAUSE }, "exited", { detail });
}

function withoutV(draft: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...draft };
  delete copy["v"];
  return copy;
}

async function openPg(db: CommandDb): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: CommandDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts", "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r12-04"), host_id: "host-a" });
  return store;
}

it("R12-04 postgres: omitted-v completions replay only for identical params", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const draft = withoutV(exitDraft("first detail"));
  expect(await store.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true });
  expect(await store.completeCommand(OUTBOX, TOKEN, [withoutV(exitDraft("first detail"))])).toEqual({ ok: true, replayed: true });
  // A different detail is a different call, not a replay of the first one.
  expect(await store.completeCommand(OUTBOX, TOKEN, [withoutV(exitDraft("second detail"))])).toEqual({ ok: false, reason: "stale_claim" });
  expect(db.calls.filter((call) => call.sql.includes("SET state = 'done'"))).toHaveLength(1);
});

it("R12-04 postgres: an unencodable payload fails before any SQL or replay match", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const bad = { ...exitDraft("bad"), payload: { ...(exitDraft("bad")["payload"] as Record<string, unknown>), detail: undefined } };
  await expect(store.completeCommand(OUTBOX, TOKEN, [bad])).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(db.calls).toEqual([]);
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

async function openFake(): Promise<FakeStore> {
  const factory = await importOrFail<{ create(kind: string, config: unknown): FakeStore }>(
    "src/infra/store/index.ts", "EventStoreFactory",
  );
  const store = factory.create("fake", { clock: { now: () => Date.parse(NOW) } });
  await store.start();
  return store;
}

async function claim(store: FakeStore, ref: string): Promise<{ goalId: string; task: string; outbox: string; token: string }> {
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: ref }) }, { max_active: 8 });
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
  return { goalId, task, outbox: claimed.outbox_id, token: claimed.claim_token };
}

it("R12-04 fake: omitted-v completions replay only for identical params", async () => {
  const store = await openFake();
  try {
    const first = await claim(store, "r12-04-fake");
    const exitOf = (detail: string): Record<string, unknown> =>
      withoutV(exitedDraft({ task: first.task, outbox: first.outbox, cause: CAUSE }, "exited", { detail }));
    expect(await store.completeCommand(first.outbox, first.token, [exitOf("first detail")])).toEqual({ ok: true });
    expect(await store.completeCommand(first.outbox, first.token, [exitOf("first detail")])).toEqual({ ok: true, replayed: true });
    expect(await store.completeCommand(first.outbox, first.token, [exitOf("second detail")])).toEqual({ ok: false, reason: "stale_claim" });

    const second = await claim(store, "r12-04-fake-bad");
    const bad = { ...exitOf("bad"), payload: { detail: undefined } };
    await expect(store.completeCommand(second.outbox, second.token, [bad])).rejects.toMatchObject({ name: "InvalidEvent" });
    expect((await store.getCommand(second.outbox))?.state).toBe("running");
  } finally {
    await store.dispose();
  }
});

it("R12-04 the digest normalizes omitted v to 1 and never returns a constant for unencodable input", async () => {
  const completeParamsDigest = await importOrFail<(drafts: readonly Record<string, unknown>[]) => string>(
    "src/infra/store/common/prepare.ts", "completeParamsDigest",
  );
  const lastParamsDigest = await importOrFail<(value: unknown) => string>(
    "src/infra/store/common/prepare.ts", "lastParamsDigest",
  );
  const explicit = exitDraft("same detail");
  const omitted = withoutV(exitDraft("same detail"));
  expect(completeParamsDigest([omitted])).toBe(completeParamsDigest([explicit]));
  expect(completeParamsDigest([omitted])).not.toBe(completeParamsDigest([withoutV(exitDraft("other detail"))]));
  expect(() => completeParamsDigest([{ type: "worker.exited", payload: { detail: undefined } }])).toThrow(expect.objectContaining({ name: "InvalidEvent" }));
  expect(() => lastParamsDigest({ retry_in_ms: 10, error: undefined })).toThrow(expect.objectContaining({ name: "InvalidEvent" }));
});
