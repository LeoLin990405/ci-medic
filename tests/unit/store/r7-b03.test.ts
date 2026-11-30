// A claim that expires, or is taken by another holder, while drafts or
// beforeCommandDone are in flight must not commit. The final write has to
// see the same token and a live database clock, then roll back on conflict.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const START = "o_01JD00000000000000000000B2";
const HASH = "ab".repeat(32);
const BASE = "a".repeat(40);
const TOKEN = "tok";
const CAUSE = "e_01JD00000000000000000000E1";
const TREE = "c".repeat(40);
const START_MS = Date.parse("2026-11-28T00:00:00.000Z");
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    return { rows: [] };
  }
}

interface PgStore {
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean; reason?: string }>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; reason?: string; state?: string }>;
  beginSpawn(outboxId: string, token: string): Promise<{ ok: boolean; reason?: string }>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
  };
}

function commandRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: `start_worker:${TASK}`, payload: { task_id: TASK },
    fingerprint: "fp", rearm_count: 0, fresh: true,
    ...extra,
  };
}

function stopRow(): Record<string, unknown> {
  return commandRow({
    id: OUTBOX, kind: "stop_worker", slot_held: false, idem_key: `stop_worker:${TASK}`,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
  });
}

function startRow(): Record<string, unknown> {
  return {
    id: START, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "dead",
    error_code: "claims_exhausted", spawn_intent_at: "2026-11-28T00:00:00.000Z",
    idem_key: `start_worker:${TASK}`, slot_held: true,
  };
}

async function bind(db: MockDb, hooks?: { beforeCommandDone?: () => Promise<void> }): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: MockDb, config: unknown, hooks?: { beforeCommandDone?: () => Promise<void> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp(`r7-b03-${db.calls.length}`), host_id: "host-a" }, hooks);
  return store;
}

function progress(): Record<string, unknown> {
  return {
    type: "worker.progress", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `worker.progress:${OUTBOX}:1`,
    payload: { task_id: TASK, outbox_id: OUTBOX, sample_seq: 1, tree_hash: TREE, changed_files: 1 },
  };
}

function exited(outbox: string): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `${outbox}:worker.exited`,
    payload: {
      task_id: TASK, outbox_id: outbox, exit_code: null, signal: null,
      reason: "crashed", duration_ms: 0, detail: "",
    },
  };
}

function rolledBack(db: MockDb): void {
  const insertAt = db.calls.findIndex((call) => call.sql.includes("INSERT INTO events"));
  const rollbackAt = db.calls.findIndex((call) => call.sql === "ROLLBACK");
  expect(insertAt).toBeGreaterThan(-1);
  expect(rollbackAt).toBeGreaterThan(insertAt);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
}

it("R7 postgres append rolls back when the claim expires after the draft write", async () => {
  const db = new MockDb();
  let locks = 0;
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) {
      locks += 1;
      return [commandRow(locks === 1 ? {} : { fresh: false, claim_token: "other" })];
    }
    return undefined;
  };
  const store = await bind(db);
  await expect(store.appendCommandEvents(OUTBOX, TOKEN, [progress()])).rejects.toMatchObject({ name: "StaleClaim" });
  rolledBack(db);
});

it("R7 postgres complete rolls back when the final done update matches no live claim", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [stopRow()];
    if (sql.includes("kind = $3")) return [startRow()];
    if (sql.includes("SET state = 'done'")) return [];
    return undefined;
  };
  const store = await bind(db);
  const done = await store.completeCommand(OUTBOX, TOKEN, [exited(START)]);
  expect(done).toEqual({ ok: false, reason: "stale_claim" });
  const mark = db.calls.find((call) => call.sql.includes("SET state = 'done'"));
  expect(mark?.sql).toContain("claim_token =");
  expect(mark?.sql).toContain("claim_expires_at > clock_timestamp()");
  expect(mark?.sql).toContain("RETURNING id");
  expect(mark?.params).toContain(TOKEN);
  rolledBack(db);
  const releaseAt = db.calls.findIndex((call) => call.sql.includes("slot_held = false"));
  const rollbackAt = db.calls.findIndex((call) => call.sql === "ROLLBACK");
  expect(releaseAt).toBeGreaterThan(-1);
  expect(rollbackAt).toBeGreaterThan(releaseAt);
});

it("R7 postgres empty complete and retry and dead and spawn roll back a stale final write", async () => {
  const emptyDb = new MockDb();
  emptyDb.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [stopRow()];
    if (sql.includes("SET state = 'done'")) return [];
    return undefined;
  };
  const empty = await bind(emptyDb);
  expect(await empty.completeCommand(OUTBOX, TOKEN, [])).toEqual({ ok: false, reason: "stale_claim" });
  expect(emptyDb.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(emptyDb.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);

  const retryDb = new MockDb();
  retryDb.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [commandRow()];
    if (sql.includes("last_outcome = 'fail'") && sql.includes("claim_token = NULL")) return [];
    return undefined;
  };
  const retry = await bind(retryDb);
  expect(await retry.failCommand(OUTBOX, TOKEN, { retry_in_ms: 0, error: "again" })).toEqual({ ok: false, reason: "stale_claim" });
  const retryMark = retryDb.calls.find((call) => call.sql.includes("last_outcome = 'fail'"));
  expect(retryMark?.sql).toContain("claim_expires_at > clock_timestamp()");
  expect(retryMark?.params).toContain(TOKEN);
  expect(retryDb.calls.some((call) => call.sql === "COMMIT")).toBe(false);

  const deadDb = new MockDb();
  deadDb.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [commandRow()];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    if (sql.includes("SET state = 'dead'")) return [];
    return undefined;
  };
  const dead = await bind(deadDb);
  expect(await dead.failCommand(OUTBOX, TOKEN, { dead: { error_code: "executor_failed", error: "down" } })).toEqual({ ok: false, reason: "stale_claim" });
  const deadMark = deadDb.calls.find((call) => call.sql.includes("SET state = 'dead'"));
  expect(deadMark?.sql).toContain("claim_token =");
  expect(deadMark?.sql).not.toContain("attempts >= 4");
  expect(deadMark?.params).toContain(TOKEN);
  rolledBack(deadDb);

  const spawnDb = new MockDb();
  spawnDb.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [commandRow()];
    if (sql.includes("spawn_intent_at = clock_timestamp()")) return [];
    return undefined;
  };
  const spawn = await bind(spawnDb);
  expect(await spawn.beginSpawn(OUTBOX, TOKEN)).toEqual({ ok: false, reason: "not_live" });
  const spawnMark = spawnDb.calls.find((call) => call.sql.includes("spawn_intent_at = clock_timestamp()"));
  expect(spawnMark?.sql).toContain("claim_token =");
  expect(spawnMark?.params).toContain(TOKEN);
  expect(spawnDb.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(spawnDb.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R7 postgres a hook that replaces the holder rolls the old complete back", async () => {
  const db = new MockDb();
  let stolen = false;
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) {
      return [stopRow()];
    }
    if (sql.includes("kind = $3")) return [startRow()];
    if (sql.includes("SET state = 'done'")) return stolen ? [] : [{ id: OUTBOX }];
    return undefined;
  };
  const store = await bind(db, {
    beforeCommandDone: () => {
      stolen = true;
      return Promise.resolve();
    },
  });
  const done = await store.completeCommand(OUTBOX, TOKEN, [exited(START)]);
  expect(stolen).toBe(true);
  expect(done).toEqual({ ok: false, reason: "stale_claim" });
  rolledBack(db);
});

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Array<Record<string, unknown>> }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: { enqueueCommand(command: Record<string, unknown>): Promise<{ outbox_id: string }> }) => Promise<void>): Promise<void>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean; reason?: string }>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; reason?: string; state?: string }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<Array<Record<string, unknown>>>;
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
        base_commit: BASE, allowed_scope: ["src/**"], manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: HASH },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
      limits_snapshot: limits(), worker_kind: "mock", sandbox_kind: "worktree",
      flags_snapshot: {
        "worker.real": false, "sandbox.container": false, "review.llm": false,
        "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
      },
      evidence: [], mock_output: null, request_hash: HASH,
    },
  };
}

function startCommand(): Record<string, unknown> {
  return {
    kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}`,
    payload: {
      task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/task-1",
      base: { kind: "fixture", commit: BASE }, objective: "do the task", scope_globs: ["src/**"],
      acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
    },
  };
}

it("R7 fake complete and fail ignore an expiry that lands inside the hook", async () => {
  const expire = async (): Promise<void> => {
    holder.clock.ms += 120_000;
  };
  const holder = { clock: { ms: START_MS } };
  const clock = holder.clock;
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown, options?: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const open = async (ref: string): Promise<{ store: FakeStore; goalId: string; outbox: string; token: string }> => {
    clock.ms = START_MS;
    const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => clock.ms } }, { hooks: { beforeCommandDone: expire } });
    await store.start();
    const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
    const goalId = String(created.goal["goal_id"]);
    const granted = await store.acquireLease(goalId, "h1", 60_000);
    if (granted === null) throw new Error("lease missing");
    await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, async (tx) => {
      await tx.enqueueCommand(startCommand());
    });
    const [claimed] = await store.claimCommands({ holder: "old", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
    if (claimed === undefined) throw new Error("claim missing");
    return { store, goalId, outbox: String(claimed["outbox_id"]), token: String(claimed["claim_token"]) };
  };
  const completed = await open("expire-complete");
  const done = await completed.store.completeCommand(completed.outbox, completed.token, [exited(completed.outbox)]);
  expect(done).toEqual({ ok: false, reason: "stale_claim" });
  expect(await completed.store.getCommand(completed.outbox)).toMatchObject({ state: "running", claim_token: completed.token });
  expect((await completed.store.readEvents(completed.goalId, 0, 20)).some((event) => event["type"] === "worker.exited")).toBe(false);

  const retried = await open("expire-retry");
  const retry = await retried.store.failCommand(retried.outbox, retried.token, { retry_in_ms: 0, error: "again" });
  expect(retry).toEqual({ ok: false, reason: "stale_claim" });
  expect(await retried.store.getCommand(retried.outbox)).toMatchObject({ state: "running", claim_token: retried.token });

  const killed = await open("expire-dead");
  const dead = await killed.store.failCommand(killed.outbox, killed.token, { dead: { error_code: "executor_failed", error: "down" } });
  expect(dead).toEqual({ ok: false, reason: "stale_claim" });
  expect(await killed.store.getCommand(killed.outbox)).toMatchObject({ state: "running", claim_token: killed.token });
  expect((await killed.store.readEvents(killed.goalId, 0, 20)).some((event) => event["type"] === "outbox.dead")).toBe(false);
});

it("R7 fake a hook that reclaims the command leaves the new holder in place", async () => {
  let nextToken = "";
  const clock = { ms: START_MS };
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown, options?: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => clock.ms } }, {
    hooks: {
      beforeCommandDone: async () => {
        clock.ms += 120_000;
        const [again] = await store.claimCommands({ holder: "new", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
        if (again === undefined) throw new Error("reclaim missing");
        nextToken = String(again["claim_token"]);
      },
    },
  });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft("reclaim") }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, async (tx) => {
    await tx.enqueueCommand(startCommand());
  });
  const [claimed] = await store.claimCommands({ holder: "old", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  const outbox = String(claimed["outbox_id"]);
  const token = String(claimed["claim_token"]);
  const done = await store.completeCommand(outbox, token, [exited(outbox)]);
  expect(done).toEqual({ ok: false, reason: "stale_claim" });
  expect(nextToken).not.toBe(token);
  expect(await store.getCommand(outbox)).toMatchObject({ state: "running", claim_token: nextToken });
  expect((await store.readEvents(goalId, 0, 20)).some((event) => event["type"] === "worker.exited")).toBe(false);

  const retryStore = loaded.EventStoreFactory.create("fake", { clock: { now: () => clock.ms } }, {
    hooks: {
      beforeCommandDone: async () => {
        clock.ms += 120_000;
        const [again] = await retryStore.claimCommands({ holder: "newer", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
        if (again === undefined) throw new Error("retry reclaim missing");
        nextToken = String(again["claim_token"]);
      },
    },
  });
  clock.ms = START_MS;
  await retryStore.start();
  const retryCreated = await retryStore.createGoal({ draft: goalDraft("reclaim-retry") }, { max_active: 4 });
  const retryGoal = String(retryCreated.goal["goal_id"]);
  const retryLease = await retryStore.acquireLease(retryGoal, "h1", 60_000);
  if (retryLease === null) throw new Error("lease missing");
  await retryStore.withGoalTx(retryGoal, { holder: "h1", epoch: retryLease.epoch }, async (tx) => {
    await tx.enqueueCommand(startCommand());
  });
  const [retryClaim] = await retryStore.claimCommands({ holder: "old", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (retryClaim === undefined) throw new Error("retry claim missing");
  const retryBox = String(retryClaim["outbox_id"]);
  const retryToken = String(retryClaim["claim_token"]);
  const retry = await retryStore.failCommand(retryBox, retryToken, { retry_in_ms: 0, error: "again" });
  expect(retry).toEqual({ ok: false, reason: "stale_claim" });
  expect(await retryStore.getCommand(retryBox)).toMatchObject({ state: "running", claim_token: nextToken });
});

it("R7 fake append rolls back when the clock expires during the draft", async () => {
  const clock = { ms: START_MS };
  let watch = false;
  let seen = 0;
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown, options?: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: {
      now: () => {
        if (!watch) return clock.ms;
        seen += 1;
        return seen <= 2 ? clock.ms : clock.ms + 120_000;
      },
    },
  });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft("append-expire") }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, async (tx) => {
    await tx.enqueueCommand(startCommand());
  });
  const [claimed] = await store.claimCommands({ holder: "old", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  const outbox = String(claimed["outbox_id"]);
  const token = String(claimed["claim_token"]);
  watch = true;
  await expect(store.appendCommandEvents(outbox, token, [{
    type: "worker.progress", v: 1, actor: "host", task_id: TASK, causation_id: created.events[0]?.["id"],
    idem_key: `worker.progress:${outbox}:1`,
    payload: { task_id: TASK, outbox_id: outbox, sample_seq: 1, tree_hash: TREE, changed_files: 1 },
  }])).rejects.toMatchObject({ name: "StaleClaim" });
  expect(await store.getCommand(outbox)).toMatchObject({ state: "running", claim_token: token });
  expect((await store.readEvents(goalId, 0, 20)).some((event) => event["type"] === "worker.progress")).toBe(false);
});
