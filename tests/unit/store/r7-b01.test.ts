// Exhausted stop_worker must be dead-lettered and then re-armed. reap() must
// leave an executable stop no matter which row was inserted first. A second
// kill must not append another outbox.enqueued while that stop is still
// claimable, and operator.kill must cause the goal.received root.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const OTHER = "g_01JD00000000000000000000C3";
const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const HASH = "ab".repeat(32);
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const REQUEST = "r_01JD00000000000000000000R1";
const REQUEST2 = "r_01JD00000000000000000000R2";
const KILL = `kill-${"ab".repeat(16)}`;
const KILL2 = `kill-${"cd".repeat(16)}`;
const ACTOR = "operator:operator";
const KINDS = ["start_worker", "run_review", "stop_worker"] as const;

interface Call {
  sql: string;
  params: readonly unknown[];
}

class Client {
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

interface GoalTx {
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string; duplicate: boolean; rearmed: boolean }>;
}

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  readEvents(goalId: string, after: number, limit: number): Promise<Record<string, unknown>[]>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string }): Promise<{ ok: boolean; state?: string }>;
  findCommandByIdemKey(key: string): Promise<Record<string, unknown> | null>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<{ goal_ids: string[] }>;
}

interface PgStore {
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<unknown>): Promise<unknown>;
}

interface AuditRow {
  kill_id: string | null;
  request_id: string;
  target: string;
}

interface Clock {
  ms: number;
}

interface Seed {
  store: FakeStore;
  goalId: string;
  lease: { holder: string; epoch: number };
  rootId: string;
  clock: Clock;
  audits: (store: object) => readonly AuditRow[];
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

function startPayload(task: string): Record<string, unknown> {
  return {
    task_id: task, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: `ws/${task}`,
    base: { kind: "fixture", commit: BASE }, objective: "do the task", scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

function reviewPayload(task: string): Record<string, unknown> {
  return {
    task_id: task, mode: "step", target_task_ids: [TASK], plan_version: 0,
    base: { kind: "fixture", commit: BASE }, head: HEAD, diff_artifacts: [`artifact:${HASH}`],
    scope_globs: ["src/**"], acceptance: { command_id: "test", argv_sha256: HASH },
  };
}

function stopPayload(task: string): Record<string, unknown> {
  return { task_id: task, reason: "stop", grace_ms: 5000 };
}

function workerStarted(outbox: string, task: string, token: string, cause: string): Record<string, unknown> {
  return {
    type: "worker.started", v: 1, actor: "host", task_id: task, causation_id: cause,
    idem_key: `${outbox}:worker.started`,
    payload: {
      task_id: task, outbox_id: outbox, claim_token: token, sandbox: "worktree",
      workspace_ref: "ws/task-1", handle: { host_id: "host-1" }, attempt: 1,
    },
  };
}

function reviewStarted(outbox: string, task: string, cause: string): Record<string, unknown> {
  return {
    type: "review.started", v: 1, actor: "reviewer", task_id: task, causation_id: cause,
    idem_key: `${outbox}:review.started`,
    payload: {
      task_id: task, outbox_id: outbox, target_task_ids: [TASK], mode: "step", plan_version: 0, head: HEAD,
    },
  };
}

function killMeta(target: string, killId: string, requestId = REQUEST): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: requestId,
    audit: { role: "operator", action: "goal_kill", target, request_id: requestId, kill_id: killId },
  };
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

function ofType(events: readonly Record<string, unknown>[], type: string): Record<string, unknown>[] {
  return events.filter((event) => event["type"] === type);
}

function idemCount(events: readonly Record<string, unknown>[], idem: string): number {
  return events.filter((event) => event["idem_key"] === idem).length;
}

async function openSeed(ref: string): Promise<Seed> {
  const clock: Clock = { ms: Date.parse("2026-11-28T00:00:00.000Z") };
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const audits = await importOrFail<(store: object) => readonly AuditRow[]>("src/infra/store/fake/engine.ts", "operatorAudits");
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => clock.ms } });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const rootId = created.events[0]?.["id"];
  if (typeof rootId !== "string") throw new Error("goal.received id missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, rootId, clock, audits };
}

async function enqueue(seed: Seed, kind: string, task: string, payload: Record<string, unknown>, idem: string): Promise<string> {
  let outbox = "";
  await seed.store.withGoalTx(seed.goalId, seed.lease, async (tx) => {
    const queued = await tx.enqueueCommand({ kind, task_id: task, payload, idem_key: idem });
    outbox = queued.outbox_id;
  });
  return outbox;
}

async function traceStart(seed: Seed, task: string): Promise<void> {
  const [claimed] = await seed.store.claimCommands({ holder: "trace", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined || claimed["task_id"] !== task) throw new Error(`start claim missing for ${task}`);
  const outbox = String(claimed["outbox_id"]);
  const token = String(claimed["claim_token"]);
  await seed.store.appendCommandEvents(outbox, token, [workerStarted(outbox, task, token, seed.rootId)]);
  const failed = await seed.store.failCommand(outbox, token, { retry_in_ms: 0, error: "release" });
  if (failed.state !== "pending") throw new Error("start release failed");
}

async function traceReview(seed: Seed, task: string): Promise<void> {
  const [claimed] = await seed.store.claimCommands({ holder: "trace", kinds: ["run_review"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined || claimed["task_id"] !== task) throw new Error(`review claim missing for ${task}`);
  const outbox = String(claimed["outbox_id"]);
  const token = String(claimed["claim_token"]);
  await seed.store.appendCommandEvents(outbox, token, [reviewStarted(outbox, task, seed.rootId)]);
  const failed = await seed.store.failCommand(outbox, token, { retry_in_ms: 0, error: "release" });
  if (failed.state !== "pending") throw new Error("review release failed");
}

async function parkFourth(seed: Seed, keys: readonly string[]): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    const rows = await Promise.all(keys.map((key) => seed.store.findCommandByIdemKey(key)));
    const parked = rows.every((row) => row !== null && row["state"] === "running" && Number(row["attempts"]) >= 4);
    if (parked) return;
    const claimed = await seed.store.claimCommands({ holder: "w", kinds: KINDS, limit: 8, lease_ms: 60_000 });
    if (claimed.length === 0) throw new Error(`nothing left to claim for ${keys.join(",")}`);
    for (const row of claimed) {
      if (Number(row["attempts"]) >= 4) continue;
      const failed = await seed.store.failCommand(String(row["outbox_id"]), String(row["claim_token"]), { retry_in_ms: 0, error: "again" });
      if (failed.ok !== true || failed.state !== "pending") throw new Error(`retry failed ${String(row["kind"])}`);
    }
  }
  throw new Error("fourth claim was not parked");
}

async function reap(seed: Seed): Promise<void> {
  seed.clock.ms += 120_000;
  await seed.store.claimCommands({ holder: "reap", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
}

function executable(row: Record<string, unknown> | null): boolean {
  if (row === null) return false;
  const attempts = Number(row["attempts"]);
  return row["state"] === "pending" && attempts < 4;
}

it("R7 enqueue locks a stop_worker by idem_key and projects a live claim", async () => {
  const db = new Client();
  db.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    return undefined;
  };
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Client, config: unknown, hooks: undefined, listen: undefined) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r7-b01"), host_id: "host-a" }, undefined, undefined);
  await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => tx.enqueueCommand({
    kind: "stop_worker",
    task_id: TASK,
    payload: stopPayload(TASK),
    idem_key: `stop_worker:${TASK}`,
  }));
  const locks = db.calls.filter((call) => call.sql.includes("idem_key = $2") && call.sql.includes("FOR UPDATE"));
  expect(locks).toHaveLength(1);
  const sql = locks[0]?.sql ?? "";
  expect(sql).toContain("AS fresh");
  expect(sql).toContain("last_error");
  expect(sql).toContain("spawn_intent_at");
  expect(sql).toContain("rearm_count");
  expect(sql).toContain("slot_held");
  expect(sql).toContain("attempts");
});

it("R7 a live second kill keeps one stop and causes the goal root", async () => {
  const seed = await openSeed("live-second-kill");
  try {
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await traceStart(seed, TASK);
    await seed.store.requestKill(seed.goalId, ACTOR, KILL, killMeta(seed.goalId, KILL));
    const stopKey = `stop_worker:${TASK}:kill`;
    const [held] = await seed.store.claimCommands({ holder: "killer", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
    expect(held?.["idem_key"]).toBe(stopKey);
    expect(Number(held?.["attempts"])).toBe(1);
    await seed.store.requestKill(seed.goalId, ACTOR, KILL2, killMeta(seed.goalId, KILL2));
    const events = await seed.store.readEvents(seed.goalId, 0, 100);
    const root = ofType(events, "goal.received").find((event) => event["goal_seq"] === 1);
    const kills = ofType(events, "operator.kill");
    expect(kills).toHaveLength(2);
    expect(kills.every((event) => event["causation_id"] === root?.["id"])).toBe(true);
    expect(idemCount(events, `outbox.enqueued:${stopKey}`)).toBe(1);
    expect(events.some((event) => String(event["idem_key"]).startsWith(`outbox.enqueued:${stopKey}:`))).toBe(false);
    const stop = await seed.store.findCommandByIdemKey(stopKey);
    expect(stop).toMatchObject({ state: "running", attempts: 1, rearm_count: 0 });
    expect(seed.audits(seed.store).map((row) => row.kill_id)).toEqual([KILL, KILL2]);
  } finally {
    await seed.store.dispose();
  }
});

it("R7 a kill audit must match the request, the target, and the kill id", async () => {
  const seed = await openSeed("audit-mismatch");
  try {
    const mismatchedRequest = {
      request_id: REQUEST,
      audit: { role: "operator", action: "goal_kill", target: seed.goalId, request_id: REQUEST2, kill_id: KILL },
    };
    const mismatchedTarget = {
      request_id: REQUEST,
      audit: { role: "operator", action: "goal_kill", target: OTHER, request_id: REQUEST, kill_id: KILL },
    };
    const mismatchedKill = {
      request_id: REQUEST,
      audit: { role: "operator", action: "goal_kill", target: seed.goalId, request_id: REQUEST, kill_id: KILL2 },
    };
    await expect(seed.store.requestKill(seed.goalId, ACTOR, KILL, mismatchedRequest)).rejects.toMatchObject({ name: "InvalidEvent" });
    await expect(seed.store.requestKill(seed.goalId, ACTOR, KILL, mismatchedTarget)).rejects.toMatchObject({ name: "InvalidEvent" });
    await expect(seed.store.requestKill(seed.goalId, ACTOR, KILL, mismatchedKill)).rejects.toMatchObject({ name: "InvalidEvent" });
    const omitted = {
      request_id: REQUEST,
      audit: { role: "operator", action: "goal_kill", target: seed.goalId, request_id: REQUEST },
    };
    await seed.store.requestKill(seed.goalId, ACTOR, KILL, omitted);
    expect(seed.audits(seed.store)).toEqual([
      { role: "operator", action: "goal_kill", target: seed.goalId, request_id: REQUEST, kill_id: KILL },
    ]);
    const events = await seed.store.readEvents(seed.goalId, 0, 20);
    expect(ofType(events, "operator.kill")).toHaveLength(1);
  } finally {
    await seed.store.dispose();
  }
});

it("R7 a second kill rearms an exhausted kill stop and keeps its dead event", async () => {
  const seed = await openSeed("exhausted-second-kill");
  try {
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await traceStart(seed, TASK);
    await seed.store.requestKill(seed.goalId, ACTOR, KILL, killMeta(seed.goalId, KILL));
    const stopKey = `stop_worker:${TASK}:kill`;
    await parkFourth(seed, [stopKey]);
    seed.clock.ms += 120_000;
    await seed.store.requestKill(seed.goalId, ACTOR, KILL2, killMeta(seed.goalId, KILL2));
    const stop = await seed.store.findCommandByIdemKey(stopKey);
    expect(stop).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
    const events = await seed.store.readEvents(seed.goalId, 0, 100);
    const root = ofType(events, "goal.received").find((event) => event["goal_seq"] === 1);
    expect(ofType(events, "operator.kill").every((event) => event["causation_id"] === root?.["id"])).toBe(true);
    expect(ofType(events, "outbox.dead").some((event) => {
      const payload = event["payload"];
      return typeof payload === "object" && payload !== null && (payload as Record<string, unknown>)["outbox_id"] === stop?.["outbox_id"];
    })).toBe(true);
    expect(idemCount(events, `outbox.enqueued:${stopKey}`)).toBe(1);
    expect(idemCount(events, `outbox.enqueued:${stopKey}:1`)).toBe(1);
    const enqueued = ofType(events, "outbox.enqueued").find((event) => event["idem_key"] === `outbox.enqueued:${stopKey}:1`);
    expect(enqueued?.["causation_id"]).toBe(root?.["id"]);
    expect(seed.audits(seed.store).map((row) => row.kill_id)).toEqual([KILL, KILL2]);
  } finally {
    await seed.store.dispose();
  }
});

it("R7 reap leaves an executable stop when the worker row was inserted first", async () => {
  const seed = await openSeed("reap-start-first");
  try {
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await enqueue(seed, "stop_worker", TASK, stopPayload(TASK), `stop_worker:${TASK}`);
    await traceStart(seed, TASK);
    await parkFourth(seed, [`start_worker:${TASK}`, `stop_worker:${TASK}`]);
    await reap(seed);
    const start = await seed.store.findCommandByIdemKey(`start_worker:${TASK}`);
    const stop = await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`);
    expect(start).toMatchObject({ state: "dead" });
    expect(executable(stop)).toBe(true);
    expect(stop).toMatchObject({ attempts: 0, rearm_count: 1 });
    const events = await seed.store.readEvents(seed.goalId, 0, 100);
    expect(ofType(events, "outbox.dead").length).toBeGreaterThan(0);
    expect(ofType(events, "worker.exited")).toHaveLength(0);
  } finally {
    await seed.store.dispose();
  }
});

it("R7 reap leaves an executable stop when the stop row was inserted first", async () => {
  const seed = await openSeed("reap-stop-first");
  try {
    await enqueue(seed, "stop_worker", TASK, stopPayload(TASK), `stop_worker:${TASK}`);
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await traceStart(seed, TASK);
    await parkFourth(seed, [`start_worker:${TASK}`, `stop_worker:${TASK}`]);
    await reap(seed);
    const start = await seed.store.findCommandByIdemKey(`start_worker:${TASK}`);
    const stop = await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`);
    expect(start).toMatchObject({ state: "dead" });
    expect(stop).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
    const events = await seed.store.readEvents(seed.goalId, 0, 100);
    expect(ofType(events, "worker.exited")).toHaveLength(0);
  } finally {
    await seed.store.dispose();
  }
});

it("R7 reap covers a worker and a review whichever row order the map uses", async () => {
  for (const order of ["work-first", "stop-first"] as const) {
    const seed = await openSeed(`reap-both-${order}`);
    try {
      if (order === "stop-first") {
        await enqueue(seed, "stop_worker", TASK, stopPayload(TASK), `stop_worker:${TASK}`);
        await enqueue(seed, "stop_worker", TASK2, stopPayload(TASK2), `stop_worker:${TASK2}`);
      }
      await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
      await enqueue(seed, "run_review", TASK2, reviewPayload(TASK2), `run_review:${TASK2}`);
      if (order === "work-first") {
        await enqueue(seed, "stop_worker", TASK, stopPayload(TASK), `stop_worker:${TASK}`);
        await enqueue(seed, "stop_worker", TASK2, stopPayload(TASK2), `stop_worker:${TASK2}`);
      }
      await traceStart(seed, TASK);
      await traceReview(seed, TASK2);
      await parkFourth(seed, [
        `start_worker:${TASK}`, `run_review:${TASK2}`, `stop_worker:${TASK}`, `stop_worker:${TASK2}`,
      ]);
      await reap(seed);
      expect(await seed.store.findCommandByIdemKey(`start_worker:${TASK}`)).toMatchObject({ state: "dead" });
      expect(await seed.store.findCommandByIdemKey(`run_review:${TASK2}`)).toMatchObject({ state: "dead" });
      expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
      expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK2}`)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
    } finally {
      await seed.store.dispose();
    }
  }
});

it("R7 requestKill of every goal stays unavailable", async () => {
  const seed = await openSeed("star-kill");
  try {
    await expect(seed.store.requestKill("*", ACTOR, KILL, killMeta("*", KILL))).rejects.toMatchObject({ name: "StoreUnavailable" });
  } finally {
    await seed.store.dispose();
  }
});
