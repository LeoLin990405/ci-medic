// An unexited worker's fourth stop claim is not coverage once the lease is gone.
// L3 must dead-letter that row and leave a pending stop before goal.stopped commits.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const TASK = "t_01JD00000000000000000000T1";
const HASH = "ab".repeat(32);
const GOAL = "g_01JD00000000000000000000C2";
const CAUSE = "e_01JD00000000000000000000E1";
const OUTBOX = "o_01JD00000000000000000000C2";
const NOW = Date.parse("2026-11-28T00:00:00.000Z");
const tmp = useTmpDirs();

interface Lease {
  holder: string;
  epoch: number;
}

interface Emergency {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  deadLetter(consumer: string, seq: number, detector: string): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<T>): Promise<T>;
  withEmergencyTx<T>(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<T>): Promise<T>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  claimCommands(query: { holder: string; kinds: string[]; limit: number; lease_ms: number }): Promise<Record<string, unknown>[]>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
}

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
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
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

function startPayload(): Record<string, unknown> {
  return {
    task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
    base: { kind: "fixture", commit: "a".repeat(40) }, objective: "do the task", scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

function guard(cause: string): Record<string, unknown> {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "guard:stop",
    payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
  };
}

function stopped(cause: string): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "stop:internal_error",
    payload: { reason: "internal_error", summary: "stop", side_effects: [] },
  };
}

function projection(): Record<string, unknown> {
  return { state: "stopped", stop_reason: "internal_error", projection_source: "emergency" };
}

async function bundle(tx: Emergency, cause: string): Promise<void> {
  await tx.deadLetter("scheduler", 1, "delivery_count");
  await tx.appendEvents([guard(cause), stopped(cause)]);
  await tx.updateGoalProjection(projection());
  await tx.advanceCursor("scheduler", 1);
}

async function openFake(hooks?: { beforeCommit?: () => Promise<void> }): Promise<Store> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown, options?: unknown): Store };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const options = hooks === undefined ? undefined : { hooks };
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => NOW } }, options);
  await store.start();
  return store;
}

async function leased(ref: string, hooks?: { beforeCommit?: () => Promise<void> }): Promise<{ store: Store; goalId: string; lease: Lease; cause: string }> {
  const store = await openFake(hooks);
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, cause };
}

async function exhaustStop(store: Store, goalId: string, lease: Lease): Promise<string> {
  let stop = "";
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.enqueueCommand({
      kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
    });
    const queued = await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    stop = queued.outbox_id;
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const claimed = await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 0 });
    expect(claimed).toHaveLength(1);
  }
  expect(await store.getCommand(stop)).toMatchObject({ state: "running", attempts: 4 });
  return stop;
}

function deadLetter(events: readonly Record<string, unknown>[], outboxId: string): Record<string, unknown> | undefined {
  return events.find((event) => {
    if (event["type"] !== "outbox.dead") return false;
    const payload = event["payload"];
    if (typeof payload !== "object" || payload === null) return false;
    const body = payload as Record<string, unknown>;
    return body["outbox_id"] === outboxId && body["error_code"] === "claims_exhausted";
  });
}

async function openPg(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r6-stop"), host_id: "host-a" });
  return store;
}

function hold(db: MockDb, stop: Record<string, unknown>): void {
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [{
        id: GOAL, state: "classify", outcome: null, stop_reason: null, last_seq: 1, last_hash: HASH,
        kill_requested: false, spent: {}, budget: {},
      }];
    }
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("type = 'goal.received'")) return [{ id: CAUSE }];
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    if (sql.includes("kind = 'start_worker'")) return [{ task_id: TASK }];
    if (sql.includes("kind = 'stop_worker'")) return [stop];
    return undefined;
  };
}

function stopRow(leaseLive: boolean): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
    attempts: 4, claim_expires_at: leaseLive ? "2026-11-28T00:00:01.000Z" : "2026-11-27T00:00:00.000Z",
    lease_live: leaseLive, idem_key: `stop_worker:${TASK}`, rearm_count: 0,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, fingerprint: HASH,
  };
}

it("R6-03 an expired fourth stop claim is replaced before the L3 stop commits", async () => {
  const { store, goalId, lease, cause } = await leased("expired-stop");
  const stop = await exhaustStop(store, goalId, lease);
  let signaled = false;
  await store.subscribe("commands_ready", () => {
    signaled = true;
  });
  await store.withEmergencyTx(goalId, lease, (tx) => bundle(tx, cause));
  expect((await store.getGoal(goalId))?.["state"]).toBe("stopped");
  expect(await store.getCommand(stop)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
  expect(deadLetter(await store.readEvents(goalId, 0, 20), stop)).toBeDefined();
  expect(signaled).toBe(true);
  const claimed = await store.claimCommands({ holder: "h2", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  expect(claimed[0]?.["outbox_id"]).toBe(stop);
});

it("R6-03 a reap racing the L3 stop still leaves a claimable stop", async () => {
  let race = false;
  let during: Promise<Record<string, unknown>[]> = Promise.resolve([]);
  const { store, goalId, lease, cause } = await leased("reap-race", {
    beforeCommit: () => {
      if (!race) return Promise.resolve();
      during = store.claimCommands({ holder: "reap", kinds: ["stop_worker"], limit: 1, lease_ms: 0 });
      return during.then(() => undefined);
    },
  });
  const stop = await exhaustStop(store, goalId, lease);
  race = true;
  await store.withEmergencyTx(goalId, lease, (tx) => bundle(tx, cause));
  expect(await during).toEqual([]);
  expect(await store.getCommand(stop)).toMatchObject({ state: "pending", attempts: 0 });
  expect(deadLetter(await store.readEvents(goalId, 0, 20), stop)).toBeDefined();
  const claimed = await store.claimCommands({ holder: "h2", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  expect(claimed[0]?.["outbox_id"]).toBe(stop);
  expect(await store.getCommand(stop)).toMatchObject({ state: "running", attempts: 1 });
});

it("R6-03 postgres dead-letters an expired fourth stop claim inside the locked L3 transaction", async () => {
  const db = new MockDb();
  hold(db, stopRow(false));
  const store = await openPg(db);
  await store.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => bundle(tx, CAUSE));
  const stopAt = db.calls.findIndex((call) => call.sql.includes("kind = 'stop_worker'") && call.sql.includes("FOR UPDATE"));
  const deadAt = db.calls.findIndex((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "outbox.dead");
  const markAt = db.calls.findIndex((call) => call.sql.includes("state = 'dead'") && call.params.includes("claims_exhausted"));
  const rearmAt = db.calls.findIndex((call) => call.sql.includes("rearm_count = rearm_count + 1") && call.params[0] === OUTBOX);
  const commitAt = db.calls.findIndex((call) => call.sql === "COMMIT");
  expect(stopAt).toBeGreaterThanOrEqual(0);
  expect(deadAt).toBeGreaterThan(stopAt);
  expect(markAt).toBeGreaterThan(deadAt);
  expect(rearmAt).toBeGreaterThan(markAt);
  expect(commitAt).toBeGreaterThan(rearmAt);
  expect(db.calls[deadAt]?.params[10]).toMatchObject({ outbox_id: OUTBOX, error_code: "claims_exhausted" });
  expect(db.calls.some((call) => call.sql.includes("pg_notify") && call.params[0] === "commands_ready")).toBe(true);
});

it("R6-03 postgres keeps a still-leased fourth stop claim as coverage", async () => {
  const db = new MockDb();
  hold(db, stopRow(true));
  const store = await openPg(db);
  await store.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => bundle(tx, CAUSE));
  expect(db.calls.some((call) => call.params.includes("claims_exhausted"))).toBe(false);
  expect(db.calls.some((call) => call.sql.includes("rearm_count = rearm_count + 1"))).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
});
