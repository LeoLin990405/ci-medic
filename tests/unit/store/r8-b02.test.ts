// A stop that exhausts by itself must stay dead. A kill stop cannot stand in for
// the normal stop. Store-generated kill enqueue and reap death point at the goal root.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const HASH = "ab".repeat(32);
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const KILL2 = `kill-${"cd".repeat(16)}`;
const ACTOR = "operator:operator";
const ROOT = "e_01JD00000000000000000000E1";
const LAST = "e_01JD00000000000000000000E9";
const START_ID = "o_01JD00000000000000000000B1";
const STOP_ID = "o_01JD00000000000000000000B2";
const KILL_ID = "o_01JD00000000000000000000B3";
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
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string }): Promise<{ ok: boolean; state?: string }>;
  findCommandByIdemKey(key: string): Promise<Record<string, unknown> | null>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<{ goal_ids: string[] }>;
}

interface PgStore {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<{ goal_ids: string[] }>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<unknown>): Promise<unknown>;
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
    task_id: task, mode: "step", target_task_ids: [task], plan_version: 0,
    base: { kind: "fixture", commit: BASE }, head: HEAD, diff_artifacts: [`artifact:${HASH}`],
    scope_globs: ["src/**"], acceptance: { command_id: "test", argv_sha256: HASH },
  };
}

function stopPayload(task: string, reason: "stop" | "kill"): Record<string, unknown> {
  return { task_id: task, reason, grace_ms: reason === "kill" ? 2000 : 5000 };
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
      task_id: task, outbox_id: outbox, target_task_ids: [task], mode: "step", plan_version: 0, head: HEAD,
    },
  };
}

function killMeta(target: string, killId: string): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target, request_id: REQUEST, kill_id: killId },
  };
}

function ofType(events: readonly Record<string, unknown>[], type: string): Record<string, unknown>[] {
  return events.filter((event) => event["type"] === type);
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    size: null, request_hash: HASH, source: "api", external_ref: "ext",
  };
}

function command(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    id: START_ID, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: "tok", attempts: 4, slot_held: true, spawn_intent_at: "2026-11-28T00:00:00.000Z",
    spawn_host: null, last_error: "again", error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: `start_worker:${TASK}`, payload: { task_id: TASK },
    fingerprint: "fp", rearm_count: 0, fresh: false, claim_open: false,
    ...extra,
  };
}

function eventInserts(db: Client, type: string): Call[] {
  return db.calls.filter((call) => call.sql.includes("INSERT INTO events") && call.params[7] === type);
}

function rearms(db: Client): Call[] {
  return db.calls.filter((call) => call.sql.includes("rearm_count = rearm_count + 1"));
}

function scriptReap(db: Client, candidates: readonly Record<string, unknown>[], catalog: readonly Record<string, unknown>[]): void {
  const dead = new Set<string>();
  const shown = (row: Record<string, unknown>): Record<string, unknown> => {
    if (!dead.has(String(row["id"]))) return row;
    return { ...row, state: "dead", fresh: false, claim_open: false };
  };
  db.handler = (sql, params) => {
    if (sql.includes("SET state = 'dead'")) {
      dead.add(String(params[0]));
      return [];
    }
    if (sql.includes("DISTINCT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FOR UPDATE NOWAIT")) return [{ id: GOAL }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("type = 'goal.received'")) return [{ id: ROOT }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: LAST }];
    if (sql.includes("AS claim_open")) return candidates.map(shown);
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return catalog.filter((row) => row["id"] === params[0]).map(shown);
    }
    if (sql.includes("idem_key = $2") && sql.includes("FOR UPDATE")) {
      return catalog.filter((row) => row["idem_key"] === params[1]).map(shown);
    }
    if (sql.includes("FROM outbox WHERE goal_id = $1") && sql.includes("FOR UPDATE")) return catalog.map(shown);
    return undefined;
  };
}

async function openSeed(ref: string, maxRunning = 4): Promise<Seed> {
  const clock: Clock = { ms: Date.parse("2026-11-28T00:00:00.000Z") };
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => clock.ms },
    max_running_start_worker: maxRunning,
  });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const rootId = created.events[0]?.["id"];
  if (typeof rootId !== "string") throw new Error("goal.received id missing");
  const granted = await store.acquireLease(goalId, "h1", 600_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, rootId, clock };
}

async function enqueue(seed: Seed, kind: string, task: string, payload: Record<string, unknown>, idem: string): Promise<string> {
  let outbox = "";
  await seed.store.withGoalTx(seed.goalId, seed.lease, async (tx) => {
    const queued = await tx.enqueueCommand({ kind, task_id: task, payload, idem_key: idem });
    outbox = queued.outbox_id;
  });
  return outbox;
}

async function traceStart(seed: Seed, task: string): Promise<string> {
  const [claimed] = await seed.store.claimCommands({ holder: "trace", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined || claimed["task_id"] !== task) throw new Error(`start claim missing for ${task}`);
  const outbox = String(claimed["outbox_id"]);
  const token = String(claimed["claim_token"]);
  await seed.store.appendCommandEvents(outbox, token, [workerStarted(outbox, task, token, seed.rootId)]);
  const failed = await seed.store.failCommand(outbox, token, { retry_in_ms: 0, error: "release" });
  if (failed.state !== "pending") throw new Error("start release failed");
  return outbox;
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

async function parkFourth(seed: Seed, keys: readonly string[], kinds: readonly string[]): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    const rows = await Promise.all(keys.map((key) => seed.store.findCommandByIdemKey(key)));
    const parked = rows.every((row) => row !== null && row["state"] === "running" && Number(row["attempts"]) >= 4);
    if (parked) return;
    const claimed = await seed.store.claimCommands({ holder: "w", kinds, limit: 8, lease_ms: 60_000 });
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

async function bindPg(db: Client, label: string): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Client, config: unknown, hooks: undefined, listen: undefined) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp(label), host_id: "host-a" }, undefined, undefined);
  return store;
}

it("R8 fake: a stop that exhausts alone stays dead until the same key is enqueued", async () => {
  const seed = await openSeed("stop-alone");
  try {
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await enqueue(seed, "stop_worker", TASK, stopPayload(TASK, "stop"), `stop_worker:${TASK}`);
    await traceStart(seed, TASK);
    await parkFourth(seed, [`start_worker:${TASK}`, `stop_worker:${TASK}`], KINDS);
    await reap(seed);
    expect(await seed.store.findCommandByIdemKey(`start_worker:${TASK}`)).toMatchObject({ state: "dead" });
    expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
    await parkFourth(seed, [`stop_worker:${TASK}`], ["stop_worker"]);
    await reap(seed);
    const stop = await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`);
    expect(stop).toMatchObject({ state: "dead", rearm_count: 1 });
    const claimed = await seed.store.claimCommands({ holder: "after", kinds: ["stop_worker"], limit: 4, lease_ms: 1000 });
    expect(claimed.filter((row) => row["idem_key"] === `stop_worker:${TASK}`)).toHaveLength(0);
    await enqueue(seed, "stop_worker", TASK, stopPayload(TASK, "stop"), `stop_worker:${TASK}`);
    expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 2 });
  } finally {
    await seed.store.dispose();
  }
});

it("R8 fake: a start or review that exhausts with its stop rearms that stop once", async () => {
  const seed = await openSeed("exhaust-together");
  try {
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await enqueue(seed, "stop_worker", TASK, stopPayload(TASK, "stop"), `stop_worker:${TASK}`);
    await enqueue(seed, "run_review", TASK2, reviewPayload(TASK2), `run_review:${TASK2}`);
    await enqueue(seed, "stop_worker", TASK2, stopPayload(TASK2, "stop"), `stop_worker:${TASK2}`);
    await traceStart(seed, TASK);
    await traceReview(seed, TASK2);
    await parkFourth(seed, [
      `start_worker:${TASK}`, `stop_worker:${TASK}`, `run_review:${TASK2}`, `stop_worker:${TASK2}`,
    ], KINDS);
    await reap(seed);
    expect(await seed.store.findCommandByIdemKey(`start_worker:${TASK}`)).toMatchObject({ state: "dead" });
    expect(await seed.store.findCommandByIdemKey(`run_review:${TASK2}`)).toMatchObject({ state: "dead" });
    expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
    expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK2}`)).toMatchObject({ state: "pending", attempts: 0, rearm_count: 1 });
  } finally {
    await seed.store.dispose();
  }
});

it("R8 fake: a pending kill stop does not cover a newly exhausted start", async () => {
  const seed = await openSeed("kill-not-coverage", 1);
  try {
    await enqueue(seed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    const startId = await traceStart(seed, TASK);
    await parkFourth(seed, [`start_worker:${TASK}`], ["start_worker"]);
    await enqueue(seed, "stop_worker", TASK, stopPayload(TASK, "kill"), `stop_worker:${TASK}:kill`);
    await reap(seed);
    const normal = await seed.store.findCommandByIdemKey(`stop_worker:${TASK}`);
    expect(normal).toMatchObject({ state: "pending", attempts: 0 });
    expect(await seed.store.findCommandByIdemKey(`stop_worker:${TASK}:kill`)).toMatchObject({ state: "pending" });
    await enqueue(seed, "start_worker", TASK2, startPayload(TASK2), `start_worker:${TASK2}`);
    const blocked = await seed.store.claimCommands({ holder: "blocked", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
    expect(blocked.filter((row) => row["task_id"] === TASK2)).toHaveLength(0);
    const claimed = await seed.store.claimCommands({ holder: "stop", kinds: ["stop_worker"], limit: 4, lease_ms: 60_000 });
    const ordinary = claimed.find((row) => row["idem_key"] === `stop_worker:${TASK}`);
    if (ordinary === undefined) throw new Error("normal stop was not claimable");
    const done = await seed.store.completeCommand(String(ordinary["outbox_id"]), String(ordinary["claim_token"]), [{
      type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: seed.rootId,
      idem_key: `${startId}:worker.exited`,
      payload: {
        task_id: TASK, outbox_id: startId, exit_code: null, signal: null,
        reason: "crashed", duration_ms: 0, detail: "",
      },
    }]);
    expect(done.ok).toBe(true);
    const events = await seed.store.readEvents(seed.goalId, 0, 40);
    expect(ofType(events, "worker.exited")).toHaveLength(1);
    const released = await seed.store.claimCommands({ holder: "next", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
    expect(released[0]?.["task_id"]).toBe(TASK2);
  } finally {
    await seed.store.dispose();
  }
});

it("R8 fake: kill enqueue and reap death point at the goal root", async () => {
  const killed = await openSeed("kill-cause");
  try {
    await enqueue(killed, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await killed.store.requestKill(killed.goalId, ACTOR, KILL, killMeta(killed.goalId, KILL));
    const first = await killed.store.readEvents(killed.goalId, 0, 40);
    const root = ofType(first, "goal.received").find((event) => event["goal_seq"] === 1);
    const killEvent = ofType(first, "operator.kill")[0];
    const enqueued = ofType(first, "outbox.enqueued").find((event) => event["idem_key"] === `outbox.enqueued:stop_worker:${TASK}:kill`);
    expect(enqueued?.["causation_id"]).toBe(root?.["id"]);
    expect(enqueued?.["causation_id"]).not.toBe(killEvent?.["id"]);
    await parkFourth(killed, [`stop_worker:${TASK}:kill`], ["stop_worker"]);
    killed.clock.ms += 120_000;
    await killed.store.requestKill(killed.goalId, ACTOR, KILL2, killMeta(killed.goalId, KILL2));
    const again = await killed.store.readEvents(killed.goalId, 0, 80);
    const rearmed = ofType(again, "outbox.enqueued").find((event) => event["idem_key"] === `outbox.enqueued:stop_worker:${TASK}:kill:1`);
    expect(rearmed?.["causation_id"]).toBe(root?.["id"]);
  } finally {
    await killed.store.dispose();
  }
});

it("R8 fake: reap death points at the goal root", async () => {
  const reaped = await openSeed("reap-cause");
  try {
    await enqueue(reaped, "start_worker", TASK, startPayload(TASK), `start_worker:${TASK}`);
    await traceStart(reaped, TASK);
    await parkFourth(reaped, [`start_worker:${TASK}`], ["start_worker"]);
    await reap(reaped);
    const events = await reaped.store.readEvents(reaped.goalId, 0, 40);
    const root = ofType(events, "goal.received").find((event) => event["goal_seq"] === 1);
    const dead = ofType(events, "outbox.dead");
    expect(dead.length).toBeGreaterThan(0);
    expect(dead.every((event) => event["causation_id"] === root?.["id"])).toBe(true);
  } finally {
    await reaped.store.dispose();
  }
});

it("R8 pg: a stop that exhausts alone is not rearmed", async () => {
  const stop = command({
    id: STOP_ID, kind: "stop_worker", idem_key: `stop_worker:${TASK}`, slot_held: false,
    payload: stopPayload(TASK, "stop"), rearm_count: 1,
  });
  const start = command({ state: "dead", error_code: "claims_exhausted", fresh: false });
  const db = new Client();
  scriptReap(db, [stop], [start, stop]);
  const store = await bindPg(db, "r8-stop-alone");
  await store.claimCommands({ holder: "reap", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  expect(eventInserts(db, "outbox.dead").length).toBeGreaterThan(0);
  expect(rearms(db)).toHaveLength(0);
  await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK, payload: stopPayload(TASK, "stop"), idem_key: `stop_worker:${TASK}`,
  }));
  expect(rearms(db)).toHaveLength(1);
});

it("R8 pg: a start and its stop that exhaust together rearm once", async () => {
  const start = command({ state: "running" });
  const stop = command({
    id: STOP_ID, kind: "stop_worker", idem_key: `stop_worker:${TASK}`, slot_held: false,
    payload: stopPayload(TASK, "stop"),
  });
  const db = new Client();
  scriptReap(db, [stop, start], [start, stop]);
  const store = await bindPg(db, "r8-together");
  await store.claimCommands({ holder: "reap", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  expect(eventInserts(db, "outbox.dead").length).toBeGreaterThan(0);
  expect(rearms(db)).toHaveLength(1);
  const inserted = db.calls.filter((call) => call.sql.includes("INSERT INTO outbox") && call.params[6] === `stop_worker:${TASK}`);
  expect(inserted).toHaveLength(0);
});

it("R8 pg: a pending kill stop does not block the normal stop insert", async () => {
  const start = command({ state: "running" });
  const kill = command({
    id: KILL_ID, kind: "stop_worker", state: "pending", attempts: 0, slot_held: false,
    idem_key: `stop_worker:${TASK}:kill`, payload: stopPayload(TASK, "kill"), fresh: false,
  });
  const db = new Client();
  scriptReap(db, [start], [start, kill]);
  const store = await bindPg(db, "r8-kill-cover");
  await store.claimCommands({ holder: "reap", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  const inserted = db.calls.filter((call) => call.sql.includes("INSERT INTO outbox") && call.params[6] === `stop_worker:${TASK}`);
  expect(inserted).toHaveLength(1);
  expect(inserted[0]?.params[4]).toBe("stop_worker");
});

it("R8 pg: kill enqueue and reap death point at the goal root", async () => {
  const killDb = new Client();
  let killInserted = false;
  killDb.handler = (sql) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("type = 'goal.received'")) return [{ id: ROOT }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: LAST }];
    if (sql.includes("INSERT INTO kill_requests")) {
      killInserted = true;
      return [];
    }
    if (sql.includes("FROM kill_requests")) {
      return killInserted ? [{ kill_id: KILL, scope: "goal", target: GOAL, actor: ACTOR, state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }] : [];
    }
    if (sql.includes("DISTINCT task_id FROM outbox")) return [{ task_id: TASK }];
    return undefined;
  };
  const killStore = await bindPg(killDb, "r8-kill-cause");
  await killStore.requestKill(GOAL, ACTOR, KILL, killMeta(GOAL, KILL));
  const enqueued = eventInserts(killDb, "outbox.enqueued");
  const operator = eventInserts(killDb, "operator.kill");
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]?.params[6]).toBe(ROOT);
  expect(enqueued[0]?.params[6]).not.toBe(operator[0]?.params[3]);

  const rearmDb = new Client();
  const exhausted = command({
    id: KILL_ID, kind: "stop_worker", idem_key: `stop_worker:${TASK}:kill`, slot_held: false,
    payload: stopPayload(TASK, "kill"),
  });
  let rearmInserted = false;
  rearmDb.handler = (sql, params) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("type = 'goal.received'")) return [{ id: ROOT }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: LAST }];
    if (sql.includes("INSERT INTO kill_requests")) {
      rearmInserted = true;
      return [];
    }
    if (sql.includes("FROM kill_requests")) {
      return rearmInserted ? [{ kill_id: KILL2, scope: "goal", target: GOAL, actor: ACTOR, state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" }] : [];
    }
    if (sql.includes("DISTINCT task_id FROM outbox")) return [{ task_id: TASK }];
    if (sql.includes("idem_key = $2") && sql.includes("FOR UPDATE")) {
      return params[1] === exhausted["idem_key"] ? [exhausted] : [];
    }
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return [exhausted];
    return undefined;
  };
  const rearmStore = await bindPg(rearmDb, "r8-kill-rearm");
  await rearmStore.requestKill(GOAL, ACTOR, KILL2, killMeta(GOAL, KILL2));
  const rearmed = eventInserts(rearmDb, "outbox.enqueued");
  expect(rearmed).toHaveLength(1);
  expect(rearmed[0]?.params[12]).toBe(`outbox.enqueued:stop_worker:${TASK}:kill:1`);
  expect(rearmed[0]?.params[6]).toBe(ROOT);
});

it("R8 pg: reap death points at the goal root", async () => {
  const deadDb = new Client();
  const start = command({ state: "running" });
  scriptReap(deadDb, [start], [start]);
  const deadStore = await bindPg(deadDb, "r8-dead-cause");
  await deadStore.claimCommands({ holder: "reap", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 });
  const dead = eventInserts(deadDb, "outbox.dead");
  expect(dead.length).toBeGreaterThan(0);
  expect(dead.every((call) => call.params[6] === ROOT)).toBe(true);
  expect(dead.some((call) => call.params[6] === LAST)).toBe(false);
});
