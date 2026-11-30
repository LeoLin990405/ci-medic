// Emergency transactions must accept only an L3 stop, then internal_error,
// and an explicit emergency projection. A warn, a late guard, or a missing
// source must not commit.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const CAUSE = "e_01JD00000000000000000000E1";
const GOAL = "g_01JD00000000000000000000C2";
const HASH = "ab".repeat(32);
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
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withEmergencyTx<T>(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<T>): Promise<T>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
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

function guard(idem: string, level: string, detector: string): Record<string, unknown> {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: idem,
    payload: { level, detector, task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
  };
}

function stopped(idem: string, reason: string): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: idem,
    payload: { reason, summary: "stop", side_effects: [] },
  };
}

function stoppedProjection(source?: string): Record<string, unknown> {
  const patch: Record<string, unknown> = { state: "stopped", stop_reason: "internal_error" };
  if (source !== undefined) patch["projection_source"] = source;
  return patch;
}

async function openFake(): Promise<Store> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): Store };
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

async function leased(): Promise<{ store: Store; goalId: string; lease: Lease }> {
  const store = await openFake();
  const created = await store.createGoal({ draft: goalDraft("em") }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch } };
}

function hold(db: MockDb): void {
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [{
        id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
        objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
        needs_turn: false, projection_source: "normal",
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
        budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
      }];
    }
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    return undefined;
  };
}

async function openPg(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("em"), host_id: "host-a" });
  return store;
}

it("R3-08 a non-L3 guard level does not commit", async () => {
  const { store, goalId, lease } = await leased();
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.appendEvents([
    guard("guard:warn", "warn", "delivery_count"),
  ]))).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("R3-08 a non-L3 detector does not commit", async () => {
  const { store, goalId, lease } = await leased();
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.appendEvents([
    guard("guard:progress", "stop", "no_progress"),
  ]))).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("R3-08 a non-internal stop reason does not commit", async () => {
  const { store, goalId, lease } = await leased();
  await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.appendEvents([stopped("stop:kill", "kill_switch")]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch", projection_source: "emergency" });
  })).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect((await store.getGoal(goalId))?.["projection_source"]).toBe("normal");
});

it("R3-08 goal.stopped before guard.escalated does not commit", async () => {
  const { store, goalId, lease } = await leased();
  await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.appendEvents([stopped("stop:early", "internal_error"), guard("guard:late", "stop", "event_rate")]);
    await tx.updateGoalProjection(stoppedProjection("emergency"));
  })).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("R3-08 an omitted projection_source does not commit the emergency stop", async () => {
  const { store, goalId, lease } = await leased();
  await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.appendEvents([guard("guard:stop", "stop", "causation_depth"), stopped("stop:internal", "internal_error")]);
    await tx.updateGoalProjection(stoppedProjection());
  })).rejects.toMatchObject({ name: "EntryNotAllowed" });
  const goal = await store.getGoal(goalId);
  expect(goal?.["state"]).toBe("classify");
  expect(goal?.["projection_source"]).toBe("normal");
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("R3-08 an L3 stop with an explicit emergency projection commits", async () => {
  const { store, goalId, lease } = await leased();
  await store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.deadLetter("scheduler", 1, "schema");
    await tx.appendEvents([guard("guard:stop", "stop", "delivery_count"), stopped("stop:internal", "internal_error")]);
    await tx.updateGoalProjection(stoppedProjection("emergency"));
    await tx.advanceCursor("scheduler", 1);
  });
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual([
    "goal.received", "guard.escalated", "goal.stopped",
  ]);
  expect((await store.getGoal(goalId))?.["projection_source"]).toBe("emergency");
});

it("R3-08 postgres rejects a warn guard and a sourceless projection before commit", async () => {
  const warn = new MockDb();
  hold(warn);
  const warnStore = await openPg(warn);
  await expect(warnStore.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => tx.appendEvents([
    guard("guard:warn", "warn", "delivery_count"),
  ]))).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(warn.calls.some((call) => call.sql === "COMMIT")).toBe(false);

  const bare = new MockDb();
  hold(bare);
  const bareStore = await openPg(bare);
  await expect(bareStore.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.appendEvents([guard("guard:stop", "stop", "delivery_count"), stopped("stop:internal", "internal_error")]);
    await tx.updateGoalProjection(stoppedProjection());
  })).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(bare.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(bare.calls.some((call) => call.sql.includes("projection_source = COALESCE"))).toBe(false);
});
