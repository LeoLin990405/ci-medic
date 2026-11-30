// A command key is canonical, and a colliding row is reused only when it is
// the same Goal, Task, and kind. Polling stop_worker still reaps exhausted stops.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const HASH = "ab".repeat(32);
const GOAL = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
const OUTBOX = "o_01JD00000000000000000000C2";
const tmp = useTmpDirs();

interface Lease {
  holder: string;
  epoch: number;
}

interface GoalTx {
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string; duplicate: boolean; rearmed: boolean }>;
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown> }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: Lease, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Record<string, unknown>[]>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string }): Promise<{ ok: boolean; state?: string }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  findCommandByIdemKey(idemKey: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
}

interface Call {
  sql: string;
  params: readonly unknown[];
}

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql);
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
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 4, max_wall_clock_s: 60 },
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

function startPayload(task = TASK): Record<string, unknown> {
  return {
    task_id: task, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
    base: { kind: "fixture", commit: "a".repeat(40) }, objective: "do the task", scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

function stopPayload(task = TASK): Record<string, unknown> {
  return { task_id: task, reason: "stop", grace_ms: 5000 };
}

interface Clock {
  ms: number;
  now(): number;
  advance(by: number): void;
}

function clock(): Clock {
  return {
    ms: Date.parse("2026-11-28T00:00:00.000Z"),
    now() {
      return this.ms;
    },
    advance(by: number) {
      this.ms += by;
    },
  };
}

async function openFake(time: Clock): Promise<Store> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): Store };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", { clock: time, max_running_start_worker: 4 });
  await store.start();
  return store;
}

async function goalOf(store: Store, ref: string): Promise<{ goalId: string; lease: Lease }> {
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { goalId, lease: { holder: "h1", epoch: granted.epoch } };
}

it("R4-08 a non-canonical stop key and a mismatched payload task are rejected", async () => {
  const store = await openFake(clock());
  const { goalId, lease } = await goalOf(store, "key");
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK, payload: stopPayload(), idem_key: "stop_worker:other",
  }))).rejects.toMatchObject({ name: "InvalidEvent" });
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(TASK2), idem_key: `start_worker:${TASK}`,
  }))).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(await store.findCommandByIdemKey("stop_worker:other")).toBeNull();
  expect(await store.findCommandByIdemKey(`start_worker:${TASK}`)).toBeNull();
});

it("R4-08 another Goal's stop row is not reused or rearmed", async () => {
  const store = await openFake(clock());
  const first = await goalOf(store, "a");
  const second = await goalOf(store, "b");
  await store.withGoalTx(first.goalId, first.lease, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK, payload: stopPayload(), idem_key: `stop_worker:${TASK}`,
  }));
  await expect(store.withGoalTx(second.goalId, second.lease, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK, payload: stopPayload(), idem_key: `stop_worker:${TASK}`,
  }))).rejects.toMatchObject({ name: "IdempotencyConflict" });
  const kept = await store.findCommandByIdemKey(`stop_worker:${TASK}`);
  expect(kept?.["goal_id"]).toBe(first.goalId);
  expect(kept?.["state"]).toBe("pending");
  expect(kept?.["rearm_count"]).toBe(0);
});

it("R4-08 polling stop_worker reaps an exhausted stop claim", async () => {
  const time = clock();
  const store = await openFake(time);
  const { goalId, lease } = await goalOf(store, "reap");
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK, payload: stopPayload(), idem_key: `stop_worker:${TASK}`,
  }));
  let outbox = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [claimed] = await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
    if (claimed === undefined) throw new Error("claim missing");
    outbox = String(claimed["outbox_id"]);
    if (attempt < 3) await store.failCommand(outbox, String(claimed["claim_token"]), { retry_in_ms: 0, error: "again" });
  }
  time.advance(1001);
  await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  const row = await store.getCommand(outbox);
  expect(row?.["state"]).toBe("dead");
  expect(row?.["error_code"]).toBe("claims_exhausted");
  const types = (await store.readEvents(goalId, 0, 20)).map((event) => event["type"]);
  expect(types).toContain("outbox.dead");
});

it("R4-08 postgres does not rearm a different kind that shares the stop key", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) {
      return [{
        id: GOAL, state: "classify", outcome: null, stop_reason: null, last_seq: 1, last_hash: HASH,
        kill_requested: false, spent: {}, budget: {},
      }];
    }
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("idem_key = $2")) {
      return [{
        id: OUTBOX, goal_id: GOAL_B, task_id: TASK, kind: "start_worker", state: "dead",
        claim_token: null, attempts: 1, slot_held: false, spawn_intent_at: null, last_error: null,
        error_code: "claims_exhausted", last_outcome: "fail", last_params_sha256: null, last_claim_token: null,
        idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: false,
      }];
    }
    return undefined;
  };
  const bindPostgres = await importOrFail<(store: Store, client: MockDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r4-key"), host_id: "host-a" });
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK, payload: stopPayload(), idem_key: `stop_worker:${TASK}`,
  }))).rejects.toMatchObject({ name: "IdempotencyConflict" });
  expect(db.calls.some((call) => call.sql.includes("rearm_count = rearm_count + 1"))).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});
