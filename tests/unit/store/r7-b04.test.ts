// An ordinary reclamation stop is the only command that may backfill one
// result. A kill stop, and a stop batch that is not exactly one draft, must
// be refused before any event or slot release commits.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const STOP = "o_01JD00000000000000000000B1";
const START = "o_01JD00000000000000000000B2";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const BASE = "a".repeat(40);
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
    if (sql.includes("RETURNING")) return { rows: [{ id: STOP }] };
    return { rows: [] };
  }
}

interface PgStore {
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
}

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Array<Record<string, unknown>> }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: { enqueueCommand(command: Record<string, unknown>): Promise<{ outbox_id: string }> }) => Promise<void>): Promise<void>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  beginSpawn(outboxId: string, token: string): Promise<{ ok: boolean }>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string }): Promise<{ ok: boolean; state?: string }>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<Array<Record<string, unknown>>>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 2, max_wall_clock_s: 60 },
  };
}

function stopRow(idem: string): Record<string, unknown> {
  return {
    id: STOP, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: idem,
    payload: { task_id: TASK, reason: idem.endsWith(":kill") ? "kill" : "stop", grace_ms: 5000 },
    fingerprint: "fp", rearm_count: 0, fresh: true,
  };
}

function startRow(): Record<string, unknown> {
  return {
    id: START, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "dead",
    error_code: "claims_exhausted", spawn_intent_at: "2026-11-28T00:00:00.000Z",
    idem_key: `start_worker:${TASK}`, slot_held: true,
  };
}

function exited(): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `${START}:worker.exited`,
    payload: {
      task_id: TASK, outbox_id: START, exit_code: null, signal: null,
      reason: "crashed", duration_ms: 0, detail: "",
    },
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

async function bind(db: MockDb): Promise<PgStore> {
  const store = {} as PgStore;
  const bindPostgres = await importOrFail<
    (store: PgStore, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r7-b04"), host_id: "host-a" });
  return store;
}

function dbFor(idem: string): MockDb {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [stopRow(idem)];
    if (sql.includes("kind = $3")) return [startRow()];
    return undefined;
  };
  return db;
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

async function rejected(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
    return "";
  } catch (error) {
    return nameOf(error);
  }
}

it("R7 a kill stop cannot backfill worker.exited", async () => {
  const db = dbFor(`stop_worker:${TASK}:kill`);
  const store = await bind(db);
  const name = await rejected(() => store.completeCommand(STOP, TOKEN, [exited()]));
  expect(name).toBe("EntryNotAllowed");
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events"))).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R7 a stop completion accepts exactly one result draft", async () => {
  const db = dbFor(`stop_worker:${TASK}`);
  const store = await bind(db);
  const name = await rejected(() => store.completeCommand(STOP, TOKEN, [exited(), exited()]));
  expect(name).toBe("EntryNotAllowed");
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events"))).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R7 fake refuses a kill stop and a two-draft stop backfill", async () => {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {});
  await store.start();
  const created = await store.createGoal({ draft: goalDraft("r7-stop-auth") }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  const lease = { holder: "h1", epoch: granted.epoch };
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.enqueueCommand(startCommand());
  });
  let startId = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
    if (claimed === undefined) throw new Error(`start claim ${attempt} missing`);
    startId = String(claimed["outbox_id"]);
    const token = String(claimed["claim_token"]);
    if (attempt === 0) expect((await store.beginSpawn(startId, token)).ok).toBe(true);
    const failed = await store.failCommand(startId, token, { retry_in_ms: 0, error: "cap" });
    expect(failed.ok).toBe(true);
  }
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "kill", grace_ms: 2000 },
      idem_key: `stop_worker:${TASK}:kill`,
    });
  });
  const claimed = await store.claimCommands({ holder: "s", kinds: ["stop_worker"], limit: 2, lease_ms: 60_000 });
  expect(claimed).toHaveLength(2);
  const views = await Promise.all(claimed.map(async (row) => ({
    row,
    command: await store.getCommand(String(row["outbox_id"])),
  })));
  const kill = views.find((item) => item.command?.["idem_key"] === `stop_worker:${TASK}:kill`);
  const ordinary = views.find((item) => item.command?.["idem_key"] === `stop_worker:${TASK}`);
  if (kill === undefined || ordinary === undefined) throw new Error("stop pair missing");
  const exit = {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `${startId}:worker.exited`,
    payload: {
      task_id: TASK, outbox_id: startId, exit_code: null, signal: null,
      reason: "crashed", duration_ms: 0, detail: "",
    },
  };
  const killName = await rejected(() => store.completeCommand(String(kill.row["outbox_id"]), String(kill.row["claim_token"]), [exit]));
  expect(killName).toBe("EntryNotAllowed");
  const pairName = await rejected(() => store.completeCommand(String(ordinary.row["outbox_id"]), String(ordinary.row["claim_token"]), [exit, exit]));
  expect(pairName).toBe("EntryNotAllowed");
  const events = await store.readEvents(goalId, 0, 40);
  expect(events.some((event) => event["type"] === "worker.exited")).toBe(false);
  expect(await store.getCommand(startId)).toMatchObject({ state: "dead", error_code: "claims_exhausted" });
});
