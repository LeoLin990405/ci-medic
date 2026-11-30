// Withdraw worker.progress from completeCommand and stop persisting K1 request_id.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const TREE = "a".repeat(40);
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface PgStore {
  completeCommand(
    outboxId: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
  ): Promise<{ ok: boolean; reason?: string }>;
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<{ goal_ids: string[] }>;
  resumeKill(killId: string): Promise<unknown>;
  takeOverForKill(goalId: string, killId: string, taker: string): Promise<unknown>;
  listIncompleteKills(): Promise<unknown>;
}

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: FakeTx) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<Array<Record<string, unknown>>>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean; reason?: string }>;
  readEvents(goalId: string, after: number, limit: number): Promise<Array<Record<string, unknown>>>;
}

interface FakeTx {
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

function limits(): Record<string, number> {
  const keys = [
    "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps",
    "max_rejections_per_phase", "max_turn_failures_per_phase", "max_retry_per_step",
    "max_replan", "max_aborts_per_phase", "turn_token_reserve", "guard_repeat_tool_n",
    "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
    "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max",
    "guard_output_bytes_max",
  ];
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = key === "guard_output_bytes_max" ? 1024 : 1;
  return out;
}

function goalDraft(ref: string): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: {
      source: "api", external_ref: ref, trigger: "manual", objective: "fix the fixture",
      target: {
        kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
        base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: HASH },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
      limits_snapshot: limits(),
      worker_kind: "mock", sandbox_kind: "worktree",
      flags_snapshot: {
        "worker.real": false, "sandbox.container": false, "review.llm": false,
        "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
      },
      evidence: [], mock_output: null, request_hash: HASH,
    },
  };
}

function progressDraft(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "worker.progress", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `worker.progress:${outbox}:1`,
    payload: { task_id: TASK, outbox_id: outbox, sample_seq: 1, tree_hash: TREE, changed_files: 1 },
  };
}

function exitedDraft(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:worker.exited`,
    payload: { task_id: TASK, outbox_id: outbox, exit_code: null, signal: null, reason: "exited", duration_ms: 0, detail: "" },
  };
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix the fixture", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    size: null, request_hash: HASH, source: "api", external_ref: "ext",
  };
}

function commandRow(): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: "start", payload: { task_id: TASK }, fingerprint: "fp",
    rearm_count: 0, fresh: true,
  };
}

async function openPg(db: MockDb): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("pg"), host_id: "host-a" });
  return store;
}

async function openFake(): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  let ms = Date.parse("2026-11-28T00:00:00.000Z");
  const store = loaded.EventStoreFactory.create("fake", {
    clock: {
      now() {
        return ms;
      },
      advance(by: number) {
        ms += by;
      },
    },
  });
  await store.start();
  return store;
}

async function claimed(store: FakeStore, ref: string): Promise<{ goalId: string; cause: string; outbox: string; token: string }> {
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"] ?? created.goal["id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("goal.received id missing");
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease was not granted");
  let outbox = "";
  await store.withGoalTx(goalId, { holder: "h1", epoch: lease.epoch }, async (tx) => {
    const queued = await tx.enqueueCommand({
      kind: "start_worker",
      task_id: TASK,
      payload: {
        task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
        base: { kind: "fixture", commit: "a".repeat(40) }, objective: "do the task", scope_globs: ["src/**"],
        acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
      },
      idem_key: `start_worker:${TASK}`,
    });
    outbox = queued.outbox_id;
  });
  const [row] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (row === undefined) throw new Error("claim missing");
  return { goalId, cause, outbox, token: String(row["claim_token"]) };
}

it("C1-CON-07 completeCommand cannot store worker.progress", async () => {
  const { EntryNotAllowed } = await importAllOrFail<{ EntryNotAllowed: new (...args: unknown[]) => Error }>(
    "src/infra/store/index.ts",
    ["EntryNotAllowed"],
  );
  const store = await openFake();
  const { goalId, cause, outbox, token } = await claimed(store, "progress-complete");
  await expect(store.completeCommand(outbox, token, [progressDraft(outbox, cause), exitedDraft(outbox, cause)])).rejects.toBeInstanceOf(EntryNotAllowed);
  expect((await store.readEvents(goalId, 0, 20)).some((event) => event["type"] === "worker.progress")).toBe(false);
  const appended = await store.appendCommandEvents(outbox, token, [progressDraft(outbox, cause)]);
  expect(appended[0]?.["type"]).toBe("worker.progress");
  expect(await store.completeCommand(outbox, token, [exitedDraft(outbox, cause)])).toMatchObject({ ok: true });
  const types = (await store.readEvents(goalId, 0, 20)).map((event) => event["type"]);
  expect(types).toContain("worker.progress");
  expect(types).toContain("worker.exited");
});

it("C1-CON-07 postgres completeCommand rolls back a progress batch", async () => {
  const { EntryNotAllowed } = await importAllOrFail<{ EntryNotAllowed: new (...args: unknown[]) => Error }>(
    "src/infra/store/index.ts",
    ["EntryNotAllowed"],
  );
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox")) return [commandRow()];
    if (sql.includes("FROM events")) return [];
    return undefined;
  };
  const store = await openPg(db);
  await expect(store.completeCommand(OUTBOX, TOKEN, [progressDraft(OUTBOX, CAUSE), exitedDraft(OUTBOX, CAUSE)])).rejects.toBeInstanceOf(EntryNotAllowed);
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "worker.progress")).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("N-2 a single-goal kill persists its request context and does not terminate backends", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    if (sql.includes("FROM kill_requests")) return [{ kill_id: KILL, scope: "goal", target: GOAL, actor: "operator:operator", state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }];
    if (sql.includes("DISTINCT task_id FROM outbox")) return [{ task_id: TASK }];
    return undefined;
  };
  const store = await openPg(db);
  const killed = await store.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  });
  expect(killed.goal_ids).toEqual([GOAL]);
  const inserted = db.calls.find((call) => call.sql.includes("INSERT INTO kill_requests"));
  expect(inserted?.sql).toContain("request_id");
  expect(inserted?.params[5]).toBe(REQUEST);
  expect(inserted?.params[6]).toBe("operator");
  expect(inserted?.params[7]).toBe("goal_kill");
  const killEvent = db.calls.find((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "operator.kill");
  expect(killEvent?.params[10]).toMatchObject({ scope: "goal", request_id: REQUEST, kill_id: KILL });
  expect(db.calls.map((call) => call.sql).join("\n")).not.toContain("pg_terminate_backend");
});
