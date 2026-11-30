// Stop, revoke, and an empty stop completion must not wait on a goal-row
// transaction, and must not lock that goal row.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const HASH = "ab".repeat(32);
const TOKEN = "tok";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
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
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface Store {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  revokeLease(goalId: string, holder: string, epoch: number): Promise<{ epoch: number }>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<unknown>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: () => Promise<T>): Promise<T>;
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

function stopRow(): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    fingerprint: "fp", rearm_count: 0, fresh: true,
  };
}

async function bind(store: Store, db: MockDb, checkout?: () => MockDb): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown, hooks: undefined, listen: undefined, lane?: { checkout: () => MockDb }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("lane"), host_id: "host-a" }, undefined, undefined, checkout === undefined ? undefined : { checkout });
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

async function settle(work: Promise<unknown>): Promise<"done" | "blocked"> {
  return Promise.race([
    work.then(() => "done" as const, () => "done" as const),
    new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), 80);
    }),
  ]);
}

it("C2-CMD-01 an empty stop completion locks only the command row", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [stopRow()];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  const done = await store.completeCommand(OUTBOX, TOKEN, []);
  expect(done.ok).toBe(true);
  const goalLock = db.calls.some((call) => call.sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(call.sql));
  expect(goalLock).toBe(false);
  expect(db.calls.some((call) => call.sql.includes("FROM outbox") && call.sql.includes("FOR UPDATE"))).toBe(true);
});

it("C2-CMD-03 a stop claim reaps exhausted commands without waiting on the goal lock", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SKIP LOCKED")) return [];
    if (sql.includes("DISTINCT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  const text = db.calls.map((call) => call.sql).join("\n");
  expect(text).toContain("DISTINCT goal_id FROM outbox");
  expect(text).toContain("SKIP LOCKED");
  const reap = text.indexOf("DISTINCT goal_id FROM outbox");
  const claim = text.indexOf("SKIP LOCKED");
  expect(reap).toBeGreaterThanOrEqual(0);
  expect(claim).toBeGreaterThan(reap);
});

it("C2-LEASE-03 stop, revoke, and kill do not wait behind a goal transaction", async () => {
  const main = new MockDb();
  const lane = new MockDb();
  main.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, main, () => lane);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => {
    entered();
    await gate;
  });
  await waiting;
  const stop = await settle(store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 }));
  const empty = await settle(store.completeCommand(OUTBOX, TOKEN, []));
  const revoked = await settle(store.revokeLease(GOAL, "h1", 1));
  const killed = await settle(store.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  }));
  release();
  await held;
  expect(stop).toBe("done");
  expect(empty).toBe("done");
  expect(revoked).toBe("done");
  expect(killed).toBe("done");
  expect(lane.calls.length).toBeGreaterThan(0);
  expect(main.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(false);
});

it("C2-CMD-01 the production store opens a stop lane besides the main client", () => {
  const source = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  expect(source).toContain("lease");
  expect(source).toContain("bypass");
});

it("C2-CMD-01 fake empty stop completion does not take the goal lock", async () => {
  const loaded = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = loaded["EventStoreFactory"] as { create(kind: string, config: unknown): FakeStore };
  const store = factory.create("fake", { tenant_id: "default" });
  await store.start();
  const created = await store.createGoal({
    draft: {
      type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
      idem_key: "root:goal.received",
      payload: {
        source: "api", external_ref: "lane", trigger: "manual", objective: "fix the fixture",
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
    },
  }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease missing");
  let outbox = "";
  await store.withGoalTx(goalId, { holder: "h1", epoch: lease.epoch }, async (tx) => {
    const queued = await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    outbox = queued.outbox_id;
  });
  const claimed = await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  const token = claimed[0]?.claim_token;
  if (token === undefined) throw new Error("stop was not claimed");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = store.withGoalTx(goalId, { holder: "h1", epoch: lease.epoch }, async () => {
    entered();
    await gate;
  });
  await waiting;
  const result = await settle(store.completeCommand(outbox, token, []));
  release();
  await held;
  expect(result).toBe("done");
  const command = await store.getCommand(outbox);
  expect(command?.["state"]).toBe("done");
});

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown> }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
  }) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ claim_token: string }>>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
}
