// Mock-pg tests for the production store. They check SQL text, parameter order,
// and transaction boundaries. They do not open a database.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const OUTBOX2 = "o_01JD00000000000000000000B2";
const CAUSE = "e_01JD00000000000000000000E1";
const ENQUEUED = "e_01JD00000000000000000000E2";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const HASH = "ab".repeat(32);
const TOKEN = "tok";
const LEASE = { holder: "h1", epoch: 1 };
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

interface Query {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

interface Listen extends Query {
  on(event: "notification", listener: (message: { channel?: string }) => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
  on(event: "end", listener: () => void): void;
  fire(channel: string): void;
  readonly sql: string[];
}

interface GoalApi {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  dueTimers(): Promise<readonly Record<string, unknown>[]>;
}

interface EmergencyApi extends GoalApi {
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
  scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<unknown>;
  cancelTimer(key: string): Promise<void>;
  markTimerFired(key: string, generation: number): Promise<void>;
  deadLetter(consumer: string, goalSeq: number, detector: string): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
}

interface Bound {
  createGoal(
    input: {
      draft: Record<string, unknown>;
      artifacts?: readonly { kind: "ci_log" | "worker_output"; sha256: string }[];
      audit?: Record<string, unknown>;
    },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
  reclaimBlobs(): Promise<void>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Record<string, unknown>[]>;
  failCommand(
    outboxId: string,
    token: string,
    failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } },
  ): Promise<{ ok: boolean; state?: string }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  renewLease(goalId: string, holder: string, epoch: number, ttl: number): Promise<boolean>;
  releaseLease(goalId: string, holder: string, epoch: number): Promise<boolean>;
  revokeLease(goalId: string, holder: string, epoch: number): Promise<{ epoch: number }>;
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<{ goal_ids: string[] }>;
  takeOverForKill(goalId: string, killId: string, taker: string): Promise<unknown>;
  listIncompleteKills(): Promise<unknown>;
  resumeKill(killId: string): Promise<unknown>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalApi) => Promise<T>): Promise<T>;
  withEmergencyTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: EmergencyApi) => Promise<T>): Promise<T>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
  recordHeartbeat(hostId: string): Promise<void>;
}

class MockDb implements Query {
  readonly calls: Call[] = [];
  inflight = 0;
  max = 0;
  delayMs = 0;
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.inflight += 1;
    this.max = Math.max(this.max, this.inflight);
    this.calls.push({ sql, params });
    if (this.delayMs > 0) {
      await new Promise((resolve) => {
        setTimeout(() => resolve(undefined), this.delayMs);
      });
    }
    try {
      const custom = this.handler(sql, params);
      if (custom !== undefined) return { rows: custom };
      return { rows: fallback(sql) };
    } finally {
      this.inflight -= 1;
    }
  }
}

class ListenClient implements Listen {
  readonly sql: string[] = [];
  private listener: ((message: { channel?: string }) => void) | undefined;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    return { rows: [] };
  }

  on(event: "notification" | "error" | "end", listener: (message: { channel?: string }) => void): void {
    if (event === "notification") this.listener = listener;
  }

  fire(channel: string): void {
    this.listener?.({ channel });
  }
}

function fallback(sql: string): Record<string, unknown>[] {
  if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
  if (sql.includes("UPDATE outbox") && sql.includes("SET state = 'running'")) {
    return [{ claimed_at: "2026-11-28T00:00:00.123456Z" }];
  }
  if (sql.includes("count(*)") || sql.includes("SUM(byte_size)")) return [{ n: 0 }];
  if (sql.includes("RETURNING")) return [{ epoch: 1, generation: 1, count: 1, n: 0 }];
  // The seal-eligibility reads: a live lease row, or since R10-04 the tenant's
  // upload row. The R12-03 GC recheck (SELECT tenant_id ... LIMIT 1) asks a
  // different question and stays empty here: nothing re-uploaded.
  if (sql.includes("reclaimed = false") && (sql.includes("leased_until > clock_timestamp()") || sql.includes("SELECT 1 FROM blob_tenant_uploads"))) {
    return [{ sha256: "live" }];
  }
  return [];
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

function taskDraft(idem: string): Record<string, unknown> {
  return {
    type: "task.created", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE, idem_key: idem,
    payload: {
      task_id: TASK, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "do the task", scope_globs: ["src/**"], attempt: 1, retry_of: null,
      workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

function stoppedDraft(): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "stop:now",
    payload: { reason: "internal_error", summary: "stop", side_effects: [] },
  };
}

function goalRow(lastSeq = 1): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix the fixture", last_seq: lastSeq, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    size: null, request_hash: HASH, source: "api", external_ref: "ext",
  };
}

function commandRow(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    idem_key: "start", payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: true,
    ...extra,
  };
}

function idx(db: MockDb, needle: string): number {
  return db.calls.findIndex((call) => call.sql.includes(needle));
}

function joined(db: MockDb): string {
  return db.calls.map((call) => call.sql).join("\n");
}

function eventTypes(db: MockDb): string[] {
  return db.calls.filter((call) => call.sql.includes("INSERT INTO events")).map((call) => String(call.params[7]));
}

async function open(db: MockDb, config: Record<string, unknown> = {}, listen?: Listen): Promise<Bound> {
  const bindPostgres = await importOrFail<(store: Bound, client: Query, config: unknown, hooks?: undefined, listen?: Listen) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Bound;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("pg"), host_id: "host-a", ...config }, undefined, listen);
  return store;
}

function hold(db: MockDb, goal: Record<string, unknown> = goalRow()): void {
  const prior = db.handler;
  db.handler = (sql, params) => {
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goal];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    return prior(sql, params);
  };
}

it("C2-SQL-00 start binds the pg client and the host hides driver errors", () => {
  const postgres = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  const main = readFileSync(repoPath("src/main.ts"), "utf8");
  expect(postgres).toContain("bindPostgres");
  expect(postgres).toContain("applySessionSettings");
  expect(postgres).toContain("checkHostStartup");
  expect(postgres).not.toContain("applyMigrations");
  expect(postgres).not.toContain('process.env["DATABASE_URL"]');
  expect(postgres).not.toContain("process.env.DATABASE_URL");
  expect(main).toContain('fail("store unavailable")');
  expect(main).not.toContain("1500");
});

it("C2-SQL-01 createGoal commits only after the audit, and a conflict rolls back", async () => {
  const bad = new MockDb();
  const refused = await open(bad);
  await expect(refused.createGoal({
    draft: goalDraft("ext-bad"),
    audit: { role: "nope", action: "goal_submit", target: "*", request_id: REQUEST },
  }, { max_active: 8 })).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(bad.calls.map((call) => call.sql)).not.toContain("BEGIN");

  const db = new MockDb();
  const store = await open(db);
  const created = await store.createGoal({
    draft: goalDraft("ext-ok"),
    audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST },
  }, { max_active: 8 });
  expect(created.created).toBe(true);
  const admission = db.calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock") && call.params[0] === "admission:default");
  expect(admission).toBeGreaterThan(idx(db, "BEGIN"));
  expect(idx(db, "INSERT INTO goals")).toBeGreaterThan(admission);
  expect(joined(db)).not.toContain("LOCK TABLE goals");
  expect(idx(db, "INSERT INTO operator_audit")).toBeGreaterThan(idx(db, "INSERT INTO goals"));
  expect(idx(db, "pg_notify")).toBeGreaterThan(idx(db, "INSERT INTO operator_audit"));
  expect(idx(db, "COMMIT")).toBeGreaterThan(idx(db, "pg_notify"));
  const notify = db.calls.find((call) => call.sql.includes("pg_notify"));
  expect(notify?.params[0]).toBe("goal_events");

  const clash = new MockDb();
  clash.handler = (sql) => {
    if (sql.includes("source = $2 AND external_ref")) return [{ id: GOAL, request_hash: "ff".repeat(32) }];
    return undefined;
  };
  const other = await open(clash);
  await expect(other.createGoal({
    draft: goalDraft("ext-clash"),
    audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST },
  }, { max_active: 8 })).rejects.toMatchObject({ name: "IdempotencyConflict" });
  expect(idx(clash, "INSERT INTO goals")).toBe(-1);
  expect(clash.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(clash.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("C2-SQL-02 traceless sandbox_unavailable writes worker.exited, and a traced review enqueues stop", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return [commandRow({})];
    return prior(sql, params);
  })(db.handler);
  const store = await open(db);
  const failed = await store.failCommand(OUTBOX, TOKEN, { dead: { error_code: "sandbox_unavailable", error: "sandbox down" } });
  expect(failed).toMatchObject({ ok: true, state: "dead" });
  expect(eventTypes(db)).toEqual(["outbox.dead", "worker.exited"]);
  expect(db.calls.filter((call) => call.sql === "BEGIN")).toHaveLength(1);
  expect(db.calls.filter((call) => call.sql === "COMMIT")).toHaveLength(1);
  const exit = db.calls.find((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "worker.exited");
  expect(exit?.params[12]).toBe(`${OUTBOX}:worker.exited`);

  const review = new MockDb();
  hold(review);
  review.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [commandRow({ kind: "run_review", attempts: 4, spawn_intent_at: "2026-11-28T00:00:00.000Z" })];
    }
    return prior(sql, params);
  })(review.handler);
  const reviewed = await open(review);
  const exhausted = await reviewed.failCommand(OUTBOX, TOKEN, { retry_in_ms: 1, error: "tired" });
  expect(exhausted).toMatchObject({ ok: true, state: "dead" });
  expect(eventTypes(review)).not.toContain("worker.exited");
  const command = review.calls.find((call) => call.sql.includes("INSERT INTO outbox"));
  expect(command?.params[4]).toBe("stop_worker");
  expect(command?.params[5]).toMatchObject({ reason: "stop", grace_ms: 5000 });
});

it("C2-SQL-03 a stop claim reaps without waiting on another goal lock", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FOR UPDATE NOWAIT")) {
      const error = new Error("locked") as Error & { code: string };
      error.code = "55P03";
      throw error;
    }
    if (sql.includes("AS claim_open")) return [{ ...commandRow({ attempts: 4 }), claim_open: true }];
    if (sql.includes("SKIP LOCKED")) {
      return [{
        id: OUTBOX, goal_id: GOAL, kind: "stop_worker", task_id: TASK, attempts: 0, slot_held: false,
        kill_requested: false, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
        idem_key: `stop_worker:${TASK}`, rearm_count: 0, spawn_intent_at: null, spawn_host: null,
      }, {
        id: OUTBOX2, goal_id: GOAL, kind: "start_worker", task_id: TASK, attempts: 0, slot_held: false,
        kill_requested: false, payload: { task_id: TASK }, idem_key: "start", rearm_count: 0,
      }];
    }
    if (sql.includes("count(*)") && sql.includes("slot_held")) return [{ n: 1 }];
    if (sql.includes("DISTINCT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    return undefined;
  };
  const store = await open(db, { max_running_start_worker: 0 });
  const claimed = await store.claimCommands({ holder: "h1", kinds: ["stop_worker", "start_worker"], limit: 4, lease_ms: 1000 });
  expect(claimed).toHaveLength(1);
  expect(claimed[0]).toMatchObject({
    outbox_id: OUTBOX, goal_id: GOAL, kind: "stop_worker", task_id: TASK, state: "running", attempts: 1,
    payload: { reason: "stop", grace_ms: 5000 },
  });
  const text = joined(db);
  expect(text).toContain("FOR UPDATE OF o SKIP LOCKED");
  expect(text).toContain("clock_timestamp()");
  expect(text).toContain("stop_worker");
  const reap = idx(db, "DISTINCT goal_id FROM outbox");
  const nowait = idx(db, "FOR UPDATE NOWAIT");
  const claim = idx(db, "FOR UPDATE OF o SKIP LOCKED");
  expect(reap).toBeGreaterThanOrEqual(0);
  expect(nowait).toBeGreaterThan(reap);
  expect(claim).toBeGreaterThan(nowait);
  expect(text).not.toContain("state = 'dead'");
  expect(db.calls.filter((call) => call.sql.includes("SET state = 'running'"))).toHaveLength(1);
  const mark = db.calls.find((call) => call.sql.includes("SET state = 'running'"));
  expect(mark?.params[1]).toBe("h1");
  expect(mark?.params[2]).toBe(1000);
});

it("C2-SQL-03a ordinary claims retain the SQL-selected enqueue event id", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SKIP LOCKED")) return [commandRow({
      id: OUTBOX, kind: "start_worker", enqueued_event_id: ENQUEUED, kill_requested: false,
    })];
    return undefined;
  };
  const store = await open(db);
  const [claimed] = await store.claimCommands({ holder: "h1", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  expect(claimed?.["enqueued_event_id"]).toBe(ENQUEUED);
  expect(claimed?.["claimed_at"]).toBe("2026-11-28T00:00:00.123456Z");
  const mark = db.calls.find((call) => call.sql.includes("SET state = 'running'"));
  expect(mark?.sql).toContain("RETURNING to_char(claimed_at AT TIME ZONE 'UTC'");
});

it("C2-SQL-03b due timer generations normalize only safe positive integers", async () => {
  const rows = [
    { key: "worker:t_01JD00000000000000000000T1", generation: "1", purpose: "worker_wallclock", ref: TASK },
    { key: "turn:turn_01JD00000000000000000000N1", generation: 2, purpose: "turn_timeout", ref: "turn_01JD00000000000000000000N1" },
  ];
  const db = new MockDb();
  hold(db);
  const prior = db.handler;
  db.handler = (sql, params) => sql.includes("FROM timers") ? rows : prior(sql, params);
  const store = await open(db);
  const due = await store.withGoalTx(GOAL, LEASE, (tx) => tx.dueTimers());
  expect(due.map((row) => row.generation)).toEqual([1, 2]);
  expect(due.every((row) => typeof row.generation === "number")).toBe(true);

  const unsafeDb = new MockDb();
  hold(unsafeDb);
  const unsafePrior = unsafeDb.handler;
  unsafeDb.handler = (sql, params) => sql.includes("FROM timers")
    ? [{ key: "worker:t_01JD00000000000000000000T1", generation: "9007199254740992", purpose: "worker_wallclock", ref: TASK }]
    : unsafePrior(sql, params);
  const unsafeStore = await open(unsafeDb);
  await expect(unsafeStore.withGoalTx(GOAL, LEASE, (tx) => tx.dueTimers())).rejects.toMatchObject({ name: "StoreUnavailable" });
});

it("C2-SQL-04 leases use clock_timestamp and release keeps the epoch", async () => {
  const db = new MockDb();
  hold(db);
  const held = db.handler;
  db.handler = (sql, params) => {
    if (sql.startsWith("UPDATE goal_leases\nSET expires_at = clock_timestamp() +")) return [];
    return held(sql, params);
  };
  const store = await open(db);
  const acquired = await store.acquireLease(GOAL, "h1", 1500);
  expect(acquired).toEqual({ epoch: 1 });
  const insert = db.calls.find((call) => call.sql.includes("INSERT INTO goal_leases"));
  expect(insert?.sql).toContain("clock_timestamp()");
  expect(insert?.sql).toContain("epoch + 1");
  expect(insert?.params[3]).toBe(1500);

  expect(await store.renewLease(GOAL, "other", 1, 1500)).toBe(false);
  const renewed = db.calls.find((call) => call.sql.startsWith("UPDATE goal_leases\nSET expires_at = clock_timestamp() +"));
  expect(renewed?.sql).toContain("expires_at > clock_timestamp()");

  expect(await store.releaseLease(GOAL, "h1", 1)).toBe(true);
  const released = db.calls.find((call) => call.sql.startsWith("UPDATE goal_leases\nSET expires_at = clock_timestamp()\n"));
  expect(released?.sql).not.toContain("epoch + 1");
  expect(released?.params).toEqual([GOAL, "h1", 1, "default"]);

  const revoked = await store.revokeLease(GOAL, "h1", 1);
  expect(revoked.epoch).toBe(1);
  const revokeSql = db.calls.find((call) => call.sql.includes("epoch = epoch + 1"));
  expect(revokeSql?.sql).toContain("clock_timestamp()");

  await store.recordHeartbeat("host-a");
  expect(db.calls.at(-1)?.sql).toContain("clock_timestamp()");
});

it("C2-SQL-05 single-goal kill is two transactions; takeover remains separately gated", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("FROM kill_requests")) return [{ kill_id: KILL, scope: "goal", target: GOAL, actor: "operator:operator", state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }];
    if (sql.includes("DISTINCT task_id FROM outbox")) return [{ task_id: TASK }];
    return prior(sql, params);
  })(db.handler);
  const store = await open(db);
  const killed = await store.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  });
  expect(killed.goal_ids).toEqual([GOAL]);
  const firstCommit = idx(db, "COMMIT");
  expect(firstCommit).toBeGreaterThan(idx(db, "INSERT INTO kill_requests"));
  expect(db.calls.slice(0, firstCommit).some((call) => call.sql.includes("FOR UPDATE"))).toBe(true);
  expect(idx(db, "lock_timeout")).toBeGreaterThan(firstCommit);
  const goalLock = idx(db, "FROM goals WHERE id = $1 AND tenant_id = $2 FOR UPDATE");
  expect(goalLock).toBeGreaterThan(idx(db, "lock_timeout"));
  expect(idx(db, "kill_requested = true")).toBeGreaterThan(goalLock);
  const notifies = db.calls.filter((call) => call.sql.includes("pg_notify")).map((call) => call.params[0]);
  expect(notifies).toContain("goal_events");
  expect(notifies).toContain("commands_ready");
  expect(eventTypes(db)).toContain("operator.kill");
  expect(eventTypes(db)).toContain("outbox.enqueued");
  const stop = db.calls.find((call) => call.sql.includes("INSERT INTO outbox"));
  expect(stop?.params[4]).toBe("stop_worker");
  expect(stop?.params[5]).toMatchObject({ reason: "kill", grace_ms: 2000 });
  expect(joined(db)).not.toContain("pg_terminate_backend");
  expect(joined(db)).not.toContain("pg_advisory_lock");

  const done = new MockDb();
  done.handler = (sql) => {
    if (sql.includes("FROM kill_requests")) return [{ kill_id: KILL, scope: "goal", target: GOAL, actor: "operator:operator", state: "completed", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }];
    return undefined;
  };
  const finished = await open(done);
  await expect(finished.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  })).resolves.toEqual({ goal_ids: [GOAL] });
  expect(joined(done)).not.toContain("kill_requested = true");
  expect(joined(done)).not.toContain("lock_timeout");

  const clash = new MockDb();
  clash.handler = (sql) => {
    if (sql.includes("FROM kill_requests")) return [{ kill_id: KILL, scope: "goal", target: GOAL, actor: "operator:admin", state: "registered", request_id: REQUEST, request_role: "admin", request_action: "goal_kill" }];
    return undefined;
  };
  const mismatched = await open(clash);
  await expect(mismatched.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  })).rejects.toMatchObject({ name: "IdempotencyConflict" });

  await expect(store.takeOverForKill(GOAL, KILL, "h1")).resolves.toMatchObject({ epoch: 1 });

  const timed = new MockDb();
  hold(timed);
  timed.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("FROM kill_requests")) return [{ kill_id: KILL, scope: "goal", target: GOAL, actor: "operator:operator", state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }];
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) {
      const error = new Error("lock_timeout") as Error & { code: string };
      error.code = "55P03";
      throw error;
    }
    return prior(sql, params);
  })(timed.handler);
  const waiting = await open(timed);
  await expect(waiting.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  })).rejects.toMatchObject({ name: "StoreUnavailable", partial: true });
});

it("C2-SQL-06 a caught conflict rolls back, and a staged stop blocks a later event", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("AND idem_key = $2")) {
      return [{
        fingerprint: "different", tenant_id: "default", goal_id: GOAL, goal_seq: 1, id: CAUSE,
        ts: "2026-11-28T00:00:00.000Z", task_id: TASK, causation_id: CAUSE, type: "task.created",
        v: 1, actor: "host", payload: {}, payload_sha256: HASH, idem_key: "once", prev_hash: HASH, hash: HASH,
      }];
    }
    return prior(sql, params);
  })(db.handler);
  const store = await open(db);
  const kept = await store.withGoalTx(GOAL, LEASE, async (tx) => {
    try {
      await tx.appendEvents([taskDraft("once")]);
    } catch (error) {
      if (!(error instanceof Error) || error.name !== "IdempotencyConflict") throw error;
    }
    return "kept";
  });
  expect(kept).toBe("kept");
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);

  const stopped = new MockDb();
  hold(stopped);
  const goal = await open(stopped);
  await expect(goal.withGoalTx(GOAL, LEASE, async (tx) => {
    await tx.appendEvents([stoppedDraft()]);
    await tx.appendEvents([taskDraft("later")]);
  })).rejects.toMatchObject({ name: "GoalTerminal" });
  expect(eventTypes(stopped)).toEqual(["goal.stopped"]);
  expect(joined(stopped)).not.toContain("task.created");
});

it("C2-SQL-07 emergency writes stay on the whitelist and the cursor stops at a real dead letter", async () => {
  const db = new MockDb();
  hold(db, goalRow(5));
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    return prior(sql, params);
  })(db.handler);
  const store = await open(db);
  await expect(store.withEmergencyTx(GOAL, LEASE, async (tx) => {
    await expect(tx.upsertTaskProjection({ id: TASK })).rejects.toMatchObject({ name: "EntryNotAllowed" });
    await expect(tx.scheduleTimer({ key: "k", due_in_ms: 10, purpose: "turn", ref: "r" })).rejects.toMatchObject({ name: "EntryNotAllowed" });
    await expect(tx.cancelTimer("k")).rejects.toMatchObject({ name: "EntryNotAllowed" });
    await expect(tx.markTimerFired("k", 1)).rejects.toMatchObject({ name: "EntryNotAllowed" });
    await expect(tx.advanceCursor("scheduler", 17)).rejects.toMatchObject({ name: "CursorRegression" });
    await tx.deadLetter("scheduler", 1, "schema");
    await tx.advanceCursor("scheduler", 1);
  })).rejects.toMatchObject({ name: "ProjectionMismatch" });
  const text = joined(db);
  expect(text).not.toContain("INSERT INTO tasks");
  expect(text).not.toContain("INSERT INTO timers");
  expect(text).not.toContain("UPDATE timers");
  expect(text).not.toContain("UPDATE dead_letters");
  expect(text).toContain("INSERT INTO dead_letters");
  expect(idx(db, "INSERT INTO dead_letters")).toBeLessThan(idx(db, "INSERT INTO cursors"));
  expect(db.calls.filter((call) => call.sql.includes("INSERT INTO cursors"))).toHaveLength(1);
  const advance = db.calls.find((call) => call.sql.includes("INSERT INTO cursors"));
  expect(advance?.params[3]).toBe(1);
});

it("C2-SQL-08 one client is not queried concurrently", async () => {
  const db = new MockDb();
  db.delayMs = 30;
  const store = await open(db);
  const both = await Promise.all([store.getGoal(GOAL), store.getGoal(GOAL)]);
  expect(both).toEqual([null, null]);
  expect(db.max).toBe(1);
});

it("C2-SQL-09 session name, NOTIFY listen, and blob reclaim revokes durably before unlink", async () => {
  const db = new MockDb();
  const applySessionSettings = await importOrFail<(client: Query, config: unknown) => Promise<void>>(
    "src/infra/store/postgres/engine.ts",
    "applySessionSettings",
  );
  await applySessionSettings(db, { application_name: "cimedic-host" });
  expect(db.calls[0]?.sql).toContain("application_name");
  expect(db.calls[0]?.params).toEqual(["cimedic-host"]);

  const listen = new ListenClient();
  const store = await open(new MockDb(), {}, listen);
  let hits = 0;
  await store.subscribe("goal_events", () => {
    hits += 1;
  });
  listen.fire("goal_events");
  expect(hits).toBe(1);
  expect(listen.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);

  const root = tmp("blobs");
  const reclaim = "cd".repeat(32);
  const path = join(root, "blobs", reclaim.slice(0, 2), reclaim);
  mkdirSync(join(root, "blobs", reclaim.slice(0, 2)), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
  writeFileSync(path, "old");
  const blobs = new MockDb();
  // R11-04: the revocation must COMMIT while the bytes still exist; only then
  // may the file be unlinked, so a later rollback can never restore seal
  // eligibility over bytes that are gone.
  let commitSawFile: boolean | undefined;
  blobs.handler = (sql) => {
    if (sql.includes("SELECT sha256, byte_size FROM blob_leases") && sql.includes("reclaimed = false")) {
      return [{ sha256: reclaim, byte_size: 3 }];
    }
    if (sql.includes("SET reclaimed = true")) return [{ sha256: reclaim }];
    if (sql === "COMMIT" && commitSawFile === undefined && blobs.calls.some((call) => call.sql.includes("SET reclaimed = true"))) {
      commitSawFile = existsSync(path);
    }
    return undefined;
  };
  const writer = await open(blobs, { data_dir: root });
  const stored = await writer.putBlob(new TextEncoder().encode("hello"));
  expect(commitSawFile).toBe(true);
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(root, "blobs", stored.sha256.slice(0, 2), stored.sha256))).toBe(true);
  expect(joined(blobs)).not.toContain("DELETE");
  expect(joined(blobs)).not.toContain("INSERT INTO artifacts");
  expect(idx(blobs, "UPDATE blob_leases")).toBeLessThan(idx(blobs, "COMMIT"));
  expect(joined(blobs)).toContain("interval '10 minutes'");
  expect(stored.sha256).toBe(createHash("sha256").update("hello").digest("hex"));
});

it("C2-DISK-01 content paths refuse links and bad digests, and a normal write can be read back", async () => {
  const DiskArtifacts = await importOrFail<new (root: string) => {
    put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
    read(sha: string): Uint8Array | null;
  }>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const root = tmp("disk");
  const disk = new DiskArtifacts(root);
  const bytes = new TextEncoder().encode("hello");
  const sha = createHash("sha256").update("hello").digest("hex");
  mkdirSync(join(root, "blobs", sha.slice(0, 2)), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
  symlinkSync(root, join(root, "blobs", sha.slice(0, 2), sha));
  await expect(disk.put(bytes)).rejects.toMatchObject({ name: "ArtifactCorrupt" });

  const clean = new DiskArtifacts(tmp("disk-ok"));
  const written = await clean.put(bytes);
  expect(written).toEqual({ sha256: sha, bytes: 5 });
  expect(clean.read(sha)).toEqual(bytes);
  expect(() => clean.read("not-a-sha")).toThrow(expect.objectContaining({
    name: "InvalidEvent",
    errors: [{ path: "/sha256", code: "invalid" }],
  }));

  const db = new MockDb();
  const store = await open(db, { data_dir: root });
  await expect(store.getArtifact(GOAL, "not-a-sha")).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/sha256", code: "invalid" }],
  });
  expect(db.calls).toEqual([]);
});

it("C2-PORT-03 secrets in the dedupe key, command key, and kill actor never reach SQL", async () => {
  const secret = "s3cretvalue";
  const db = new MockDb();
  const store = await open(db, { known_secrets: [secret] });
  let leaked = "";
  try {
    await store.createGoal({
      draft: goalDraft(`ext-${secret}`),
      audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST },
    }, { max_active: 8 });
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/external_ref", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(secret);
  expect(JSON.stringify(db.calls)).not.toContain(secret);

  const commands = new MockDb();
  hold(commands);
  const worker = await open(commands, { known_secrets: [secret] });
  let commandError = "";
  try {
    await worker.withGoalTx(GOAL, LEASE, (tx) => (tx as GoalApi & {
      enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
    }).enqueueCommand({
      kind: "start_worker",
      task_id: TASK,
      payload: {},
      idem_key: `start-${secret}`,
    }));
  } catch (error) {
    commandError = JSON.stringify(error);
    expect(error).toMatchObject({ errors: [{ path: "/idem_key", code: "secret_in_structural_field" }] });
  }
  expect(commandError).not.toContain(secret);
  expect(JSON.stringify(commands.calls)).not.toContain(secret);

  const kills = new MockDb();
  hold(kills);
  const killer = await open(kills, { known_secrets: [secret] });
  let killError = "";
  try {
    await killer.requestKill(GOAL, `operator:${secret}`, KILL, {
      request_id: REQUEST,
      audit: { role: "operator", action: "kill", target: GOAL, request_id: REQUEST },
    });
  } catch (error) {
    killError = JSON.stringify(error);
    expect(error).toMatchObject({ errors: [{ path: "/actor", code: "secret_in_structural_field" }] });
  }
  expect(killError).not.toContain(secret);
  expect(JSON.stringify(kills.calls)).not.toContain(secret);
});

function evidenced(ref: string, sha: string): Record<string, unknown> {
  const draft = goalDraft(ref);
  const payload = draft["payload"];
  if (typeof payload !== "object" || payload === null) throw new Error("draft payload missing");
  return { ...draft, payload: { ...payload, evidence: [`artifact:${sha}`] } };
}

it("C2-PRIV-01 putBlob does not delete or insert artifact rows and leases bytes under the blob lock", async () => {
  const root = tmp("r2-b01-put");
  const db = new MockDb();
  const store = await open(db, { data_dir: root, host_id: "host-a" });
  const stored = await store.putBlob(new TextEncoder().encode("hello"));
  expect(joined(db)).not.toContain("DELETE");
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO artifacts"))).toBe(false);
  const locks = db.calls.filter((call) => call.sql.includes("pg_advisory_xact_lock")).map((call) => call.params[0]);
  expect(locks[0]).toBe("blobs:quota");
  expect(locks).toContain(`blob:${stored.sha256}`);
  expect(locks.indexOf("blobs:quota")).toBeLessThan(locks.indexOf(`blob:${stored.sha256}`));
  const lease = db.calls.find((call) => call.sql.includes("INSERT INTO blob_leases") && call.sql.includes("byte_size"));
  expect(lease?.params).toEqual(["default", stored.sha256, stored.bytes]);
  expect(existsSync(join(root, "blobs", stored.sha256.slice(0, 2), stored.sha256))).toBe(true);
  const begin = idx(db, "BEGIN");
  const locked = idx(db, "pg_advisory_xact_lock");
  const leased = idx(db, "INSERT INTO blob_leases");
  // R11-04: reclaim revocation commits in its own earlier transaction; the
  // lease must sit before the COMMIT of its own upload transaction.
  const commit = db.calls.map((call) => call.sql).lastIndexOf("COMMIT");
  expect(locked).toBeGreaterThan(begin);
  expect(leased).toBeGreaterThan(locked);
  expect(commit).toBeGreaterThan(leased);
});

it("C2-ART-01 createGoal rejects a missing or corrupt file and inserts the artifact only after the blob lock", async () => {
  const root = tmp("r2-b01-goal");
  const writer = new MockDb();
  const source = await open(writer, { data_dir: root, host_id: "host-a" });
  const stored = await source.putBlob(new TextEncoder().encode("hello"));
  const file = join(root, "blobs", stored.sha256.slice(0, 2), stored.sha256);
  // The published leaf is mode 0400. The corruption has to be written by this test, so it is opened for write first.
  chmodSync(file, 0o600);
  writeFileSync(file, "corrupt");

  const corrupt = new MockDb();
  corrupt.handler = (sql) => {
    if (sql.includes("FROM artifacts WHERE sha256")) return [{ byte_size: stored.bytes }];
    return undefined;
  };
  const corruptStore = await open(corrupt, { data_dir: root, host_id: "host-a" });
  await expect(corruptStore.createGoal({
    draft: evidenced("corrupt-ref", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
    audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST },
  }, { max_active: 8 })).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/artifacts", code: "artifact_missing" }],
  });
  expect(joined(corrupt)).not.toContain("INSERT INTO goals");

  const missing = new MockDb();
  missing.handler = (sql) => {
    if (sql.includes("FROM artifacts WHERE sha256")) return [{ byte_size: stored.bytes }];
    return undefined;
  };
  unlinkSync(file);
  const missingStore = await open(missing, { data_dir: root, host_id: "host-a" });
  await expect(missingStore.createGoal({
    draft: evidenced("missing-ref", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
    audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST },
  }, { max_active: 8 })).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/artifacts", code: "artifact_missing" }],
  });
  expect(joined(missing)).not.toContain("INSERT INTO goals");

  writeFileSync(file, "hello");
  const ok = new MockDb();
  const okStore = await open(ok, { data_dir: root, host_id: "host-a" });
  const created = await okStore.createGoal({
    draft: evidenced("good-ref", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
    audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST },
  }, { max_active: 8 });
  expect(created.created).toBe(true);
  const admissionAt = ok.calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock") && call.params[0] === "admission:default");
  const lockAt = ok.calls.findIndex((call) => call.sql.includes("pg_advisory_xact_lock") && call.params[0] === `blob:${stored.sha256}`);
  const artifactAt = idx(ok, "INSERT INTO artifacts");
  const refAt = idx(ok, "INSERT INTO artifact_refs");
  expect(admissionAt).toBeGreaterThan(idx(ok, "BEGIN"));
  expect(lockAt).toBeGreaterThan(admissionAt);
  expect(artifactAt).toBeGreaterThan(lockAt);
  expect(refAt).toBeGreaterThan(artifactAt);
  expect(idx(ok, "INSERT INTO goals")).toBeGreaterThan(lockAt);
  expect(ok.calls.find((call) => call.params[0] === `blob:${stored.sha256}`)?.params).toEqual([`blob:${stored.sha256}`]);
  const inserted = ok.calls.find((call) => call.sql.includes("INSERT INTO artifacts"));
  expect(inserted?.params).toEqual(["default", stored.sha256, stored.bytes]);
  expect(joined(ok)).not.toContain("DELETE");
});

it("C2-ART-03 reclaim updates the lease under the blob lock and unlinks only after the revocation commits", async () => {
  const root = tmp("r2-b01-reclaim");
  const reclaim = "cd".repeat(32);
  const path = join(root, "blobs", reclaim.slice(0, 2), reclaim);
  mkdirSync(join(root, "blobs", reclaim.slice(0, 2)), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
  writeFileSync(path, "old");
  const db = new MockDb();
  // R11-04: the first COMMIT carries the durable revocation with the bytes
  // still present; the unlink runs afterwards under the per-sha lock.
  let firstCommitSawFile: boolean | undefined;
  let lastCommitSawFile = false;
  db.handler = (sql) => {
    if (sql.includes("SELECT sha256, byte_size FROM blob_leases") && sql.includes("reclaimed = false")) {
      return [{ sha256: reclaim, byte_size: 3 }];
    }
    if (sql.includes("SET reclaimed = true")) return [{ sha256: reclaim }];
    if (sql === "COMMIT") {
      const saw = existsSync(path);
      if (firstCommitSawFile === undefined) firstCommitSawFile = saw;
      lastCommitSawFile = saw;
    }
    return undefined;
  };
  const store = await open(db, { data_dir: root, host_id: "host-a" });
  await store.reclaimBlobs();
  expect(firstCommitSawFile).toBe(true);
  expect(lastCommitSawFile).toBe(false);
  expect(existsSync(path)).toBe(false);
  expect(joined(db)).not.toContain("DELETE");
  const locks = db.calls.filter((call) => call.sql.includes("pg_advisory_xact_lock")).map((call) => call.params[0]);
  expect(locks).toEqual(["blobs:quota", `blob:${reclaim}`, `blob:${reclaim}`]);
  expect(idx(db, "UPDATE blob_leases")).toBeLessThan(idx(db, "COMMIT"));
});

