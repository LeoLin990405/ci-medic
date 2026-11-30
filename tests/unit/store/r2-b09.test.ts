// Cross-connection kill idempotency, K1-only pending goals, and fail replay.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const STOP = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const ACTOR = "operator:operator";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const BASE = "a".repeat(40);
const tmp = useTmpDirs();

function killRow(actor = ACTOR, state = "registered"): Record<string, unknown> {
  return {
    kill_id: KILL, scope: "goal", target: GOAL, actor, state,
    request_id: REQUEST, request_role: "operator", request_action: "goal_kill",
  };
}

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
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<{ goal_ids: string[] }>;
  resumeKill(killId: string): Promise<{ goal_ids: string[] }>;
  listKillPending(): Promise<string[]>;
  failCommand(
    outboxId: string,
    token: string,
    failure: { retry_in_ms: number; error: string },
  ): Promise<{ ok: boolean; state?: string; replayed?: boolean; reason?: string }>;
  completeCommand(
    outboxId: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
  ): Promise<{ ok: boolean; reason?: string; replayed?: boolean }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
}

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  failCommand(
    outboxId: string,
    token: string,
    failure: { retry_in_ms: number; error: string },
  ): Promise<{ ok: boolean; state?: string; replayed?: boolean; reason?: string }>;
  completeCommand(
    outboxId: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
  ): Promise<{ ok: boolean; reason?: string }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<Record<string, unknown>[]>;
}

interface GoalTx {
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
  };
}

function commandSnap(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: STOP, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: "start", payload: { task_id: TASK }, fingerprint: "fp",
    rearm_count: 0, fresh: true,
    ...extra,
  };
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

function killMeta(): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  };
}

function eventTypes(db: MockDb): string[] {
  return db.calls.filter((call) => call.sql.includes("INSERT INTO events")).map((call) => String(call.params[7]));
}

function compact(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

async function bind(db: MockDb): Promise<PgStore> {
  const bindPostgres = await importOrFail<(store: PgStore, client: MockDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("b09"), host_id: "host-a" });
  return store;
}

function hold(db: MockDb): void {
  const prior = db.handler;
  db.handler = (sql, params) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    return prior(sql, params);
  };
}

it("C2-KILL-01 a kill completed after K1 is not applied again", async () => {
  const db = new MockDb();
  hold(db);
  let lookups = 0;
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("FROM kill_requests")) {
      lookups += 1;
      if (lookups === 1) return [killRow()];
      return [killRow(ACTOR, "completed")];
    }
    if (sql.includes("DISTINCT task_id FROM outbox")) return [{ task_id: TASK }];
    if (sql.includes("FROM outbox") && sql.includes("idem_key = $2")) {
      return [{
        id: STOP, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "done",
        attempts: 1, rearm_count: 0, fingerprint: "fp", idem_key: `stop_worker:${TASK}:kill`, slot_held: false,
      }];
    }
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  const killed = await store.requestKill(GOAL, ACTOR, KILL, killMeta());
  expect(killed).toEqual({ goal_ids: [GOAL] });
  expect(db.calls.filter((call) => call.sql.includes("rearm_count = rearm_count + 1"))).toEqual([]);
  expect(db.calls.filter((call) => call.sql.includes("INSERT INTO operator_audit"))).toEqual([]);
  expect(eventTypes(db).filter((type) => type === "operator.kill")).toEqual([]);
  const goalLock = db.calls.findIndex((call) => call.sql.includes("FROM goals") && call.sql.includes("FOR UPDATE"));
  const second = db.calls.findIndex((call, index) => index > goalLock && call.sql.includes("FROM kill_requests"));
  expect(second).toBeGreaterThan(goalLock);
  expect(db.calls.filter((call) => call.sql.includes("FROM kill_requests"))).toHaveLength(2);
});

it("C2-KILL-01 a different actor seen after the goal lock conflicts", async () => {
  const db = new MockDb();
  hold(db);
  let lookups = 0;
  db.handler = ((prior) => (sql: string) => {
    if (sql.includes("FROM kill_requests")) {
      lookups += 1;
      if (lookups === 1) return [killRow()];
      return [killRow("operator:admin")];
    }
    return prior(sql, []);
  })(db.handler);
  const store = await bind(db);
  await expect(store.requestKill(GOAL, ACTOR, KILL, killMeta())).rejects.toMatchObject({ name: "IdempotencyConflict", kill_id: KILL });
  expect(eventTypes(db)).not.toContain("operator.kill");
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("C2-KILL-01 a lock timeout keeps the registered kill id", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("FROM kill_requests")) return [killRow()];
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) {
      const error = new Error("lock_timeout") as Error & { code: string };
      error.code = "55P03";
      throw error;
    }
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  await expect(store.requestKill(GOAL, ACTOR, KILL, killMeta())).rejects.toMatchObject({
    name: "StoreUnavailable",
    partial: true,
    kill_id: KILL,
  });
  const insert = db.calls.find((call) => call.sql.includes("INSERT INTO kill_requests"));
  expect(insert?.params[1]).toBe(KILL);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
});

it("C2-LEASE-05 listKillPending returns a goal whose single-goal kill is only registered", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    const text = compact(sql);
    const visible = text.includes("g.kill_requested AND NOT EXISTS ( SELECT 1 FROM events e WHERE e.goal_id = g.id AND e.tenant_id = g.tenant_id AND e.type = 'goal.stopped' ) ) OR EXISTS ( SELECT 1 FROM kill_requests k WHERE k.tenant_id = g.tenant_id AND k.scope = 'goal' AND k.target = g.id AND k.state = 'registered' )");
    return visible ? [{ id: GOAL }] : [];
  };
  const store = await bind(db);
  const ids = await store.listKillPending();
  const call = db.calls.find((item) => item.sql.includes("FROM goals"));
  expect(call?.params).toEqual(["default"]);
  const text = compact(call?.sql ?? "");
  expect(text).toContain("g.kill_requested AND NOT EXISTS ( SELECT 1 FROM events e WHERE e.goal_id = g.id AND e.tenant_id = g.tenant_id AND e.type = 'goal.stopped' ) ) OR EXISTS ( SELECT 1 FROM kill_requests k WHERE k.tenant_id = g.tenant_id AND k.scope = 'goal' AND k.target = g.id AND k.state = 'registered' )");
  expect(ids).toEqual([GOAL]);
});

it("N-2 resumeKill replays a completed single kill from its persisted context", async () => {
  const db = new MockDb();
  hold(db);
  const prior = db.handler;
  db.handler = (sql, params) => sql.includes("FROM kill_requests") ? [killRow(ACTOR, "completed")] : prior(sql, params);
  const store = await bind(db);
  await expect(store.resumeKill(KILL)).resolves.toEqual({ goal_ids: [GOAL] });
  expect(db.calls.some((call) => call.sql.includes("FROM kill_requests"))).toBe(true);
  expect(eventTypes(db)).not.toContain("operator.kill");
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO operator_audit"))).toBe(false);
});

it("C2-CMD-02 the same fail token replays until the command is claimed again", async () => {
  const db = new MockDb();
  const failure = { retry_in_ms: 5000, error: "retry" };
  let phase: "live" | "retried" | "reclaimed" = "live";
  let digest = "";
  db.handler = (sql, params) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      if (phase === "live") return [commandSnap()];
      if (phase === "retried") {
        return [commandSnap({
          state: "pending", claim_token: null, fresh: false, last_outcome: "fail",
          last_params_sha256: digest, last_claim_token: TOKEN,
        })];
      }
      return [commandSnap({ claim_token: "new-token", last_claim_token: null, fresh: true, last_outcome: null })];
    }
    if (sql.includes("last_outcome = 'fail'") && sql.includes("claim_token = NULL")) {
      digest = String(params[3]);
      phase = "retried";
      return [{ id: STOP }];
    }
    if (sql.includes("FOR UPDATE OF o SKIP LOCKED")) {
      return [{
        id: STOP, goal_id: GOAL, kind: "start_worker", task_id: TASK, attempts: 1, slot_held: true,
        payload: { task_id: TASK }, idem_key: "start", rearm_count: 0, spawn_intent_at: null,
        spawn_host: null, kill_requested: false,
      }];
    }
    if (sql.includes("SET state = 'running'")) {
      phase = "reclaimed";
      return [];
    }
    return undefined;
  };
  const store = await bind(db);
  const first = await store.failCommand(STOP, TOKEN, failure);
  expect(first).toMatchObject({ ok: true, state: "pending" });
  const retry = db.calls.find((call) => call.sql.includes("last_outcome = 'fail'") && call.sql.includes("claim_token = NULL"));
  expect(retry?.sql).toContain("last_claim_token = claim_token");
  const lock = db.calls.find((call) => call.sql.includes("FROM outbox WHERE id = $1") && call.sql.includes("FOR UPDATE"));
  expect(lock?.sql).toContain("last_claim_token");
  const replay = await store.failCommand(STOP, TOKEN, failure);
  expect(replay).toEqual({ ok: true, state: "pending", replayed: true });
  expect(db.calls.filter((call) => call.sql.includes("last_outcome = 'fail'") && call.sql.includes("claim_token = NULL"))).toHaveLength(1);
  const claimed = await store.claimCommands({ holder: "h1", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  expect(claimed).toHaveLength(1);
  const marked = db.calls.find((call) => call.sql.includes("SET state = 'running'"));
  expect(marked?.sql).toContain("last_claim_token = NULL");
  expect(await store.failCommand(STOP, TOKEN, failure)).toEqual({ ok: false, reason: "stale_claim" });
  expect(await store.completeCommand(STOP, TOKEN, [])).toEqual({ ok: false, reason: "stale_claim" });
});

it("C2-CMD-02 the fake store retires a fail token until the next claim", async () => {
  const time = { ms: Date.parse("2026-11-28T00:00:00.000Z") };
  const loaded = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = loaded["EventStoreFactory"] as { create(kind: string, config: unknown): FakeStore };
  const store = factory.create("fake", { clock: { now: () => time.ms } });
  await store.start();
  const created = await store.createGoal({
    draft: {
      type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
      idem_key: "root:goal.received",
      payload: {
        source: "api", external_ref: "fail-replay", trigger: "manual", objective: "fix the fixture",
        target: {
          kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
          base_commit: BASE, allowed_scope: ["src/**"], manifest_sha256: null,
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
    },
  }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}`,
    payload: {
      task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
      base: { kind: "fixture", commit: BASE }, objective: "do the task", scope_globs: ["src/**"],
      acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
    },
  }));
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  const outbox = String(claimed["outbox_id"]);
  const token = String(claimed["claim_token"]);
  const failure = { retry_in_ms: 10, error: "retry" };
  expect(await store.failCommand(outbox, token, failure)).toMatchObject({ ok: true, state: "pending" });
  const stored = await store.getCommand(outbox);
  expect(stored?.["claim_token"]).toBeNull();
  expect(stored?.["last_claim_token"]).toBe(token);
  expect(await store.failCommand(outbox, token, failure)).toEqual({ ok: true, state: "pending", replayed: true });
  expect(await store.completeCommand(outbox, token, [{
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:worker.exited`,
    payload: { task_id: TASK, outbox_id: outbox, exit_code: null, signal: null, reason: "crashed", duration_ms: 0, detail: "" },
  }])).toEqual({ ok: false, reason: "stale_claim" });
  const events = await store.readEvents(goalId, 0, 20);
  expect(events.filter((event) => event["type"] === "worker.exited")).toHaveLength(0);
  time.ms += 10;
  const [again] = await store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (again === undefined) throw new Error("reclaim missing");
  expect(again["claim_token"]).not.toBe(token);
  expect((await store.getCommand(outbox))?.["last_claim_token"]).toBeNull();
  expect(await store.failCommand(outbox, token, failure)).toEqual({ ok: false, reason: "stale_claim" });
});
