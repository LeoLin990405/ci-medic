// Two goals can both pass the empty owner precheck. The write that loses must
// roll back its events and cursor. createGoal may store only ci_log and
// worker_output. Projections and task rows must reject unknown enums and secrets
// before a parameter is bound.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000C1";
const HASH = "ab".repeat(32);
const HASH2 = "cd".repeat(32);
const SECRET = "SyntheticSecretValue";
const LEASE = { holder: "h1", epoch: 1 };

interface Call {
  sql: string;
  params: readonly unknown[];
}

class Client {
  readonly calls: Call[] = [];
  goalId = "";
  sentEvent = false;
  sentCursor = false;
  committed = false;
  rolled = false;
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | Promise<Record<string, unknown>[] | undefined> | undefined = () => undefined;

  constructor(readonly name: string) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    if (sql === "COMMIT") this.committed = true;
    if (sql === "ROLLBACK") this.rolled = true;
    if (sql.includes("INSERT INTO events")) this.sentEvent = true;
    if (sql.includes("INSERT INTO cursors")) this.sentCursor = true;
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql) && typeof params[0] === "string") this.goalId = params[0];
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    return { rows: fallback(sql) };
  }
}

function fallback(sql: string): Record<string, unknown>[] {
  if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
  if (sql.includes("count(*)") || sql.includes("SUM(byte_size)")) return [{ n: 0 }];
  if (sql.includes("reclaimed = false") && sql.includes("leased_until > clock_timestamp()")) return [{ sha256: "live" }];
  return [];
}

interface Held {
  client: Client;
  release(reason?: unknown): void;
}

type Kind = "general" | "bypass" | "stop" | "cancel";

function leaseOf(groups: Record<Kind, Client[]>): (kind: Kind) => Promise<Held> {
  const free: Record<Kind, Client[]> = {
    general: [...groups.general],
    bypass: [...groups.bypass],
    stop: [...groups.stop],
    cancel: [...groups.cancel],
  };
  const waiters: Record<Kind, Array<(client: Client) => void>> = {
    general: [], bypass: [], stop: [], cancel: [],
  };
  return (kind) => new Promise((resolve) => {
    const give = (client: Client): void => {
      let released = false;
      resolve({
        client,
        release() {
          if (released) return;
          released = true;
          const waiter = waiters[kind].shift();
          if (waiter !== undefined) waiter(client);
          else free[kind].push(client);
        },
      });
    };
    const next = free[kind].pop();
    if (next !== undefined) give(next);
    else waiters[kind].push(give);
  });
}

interface Tx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
}

interface PgStore {
  createGoal(
    input: { draft: Record<string, unknown>; artifacts?: readonly { kind: string; sha256: string }[] },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string }>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => Promise<unknown>): Promise<unknown>;
  withEmergencyTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => Promise<unknown>): Promise<unknown>;
}

async function bind(db: Client, config: Record<string, unknown> = {}, lease?: (kind: Kind) => Promise<Held>): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Client, config: unknown, hooks: undefined, listen: undefined, lane?: { lease: (kind: Kind) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  const lane = lease === undefined ? undefined : { lease };
  bindPostgres(store, db, {
    tenant_id: "default", data_dir: tmp(`r6-b05-${db.name}`), host_id: "host-a", ...config,
  }, undefined, undefined, lane);
  return store;
}

function goalRow(id: string): Record<string, unknown> {
  return {
    id, state: "classify", last_hash: HASH, last_seq: 1, kill_requested: false,
    spent: {}, budget: {}, outcome: null, stop_reason: null,
  };
}

function hold(db: Client, goalId = GOAL): void {
  db.handler = (sql) => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 7 }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow(goalId)];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("INSERT INTO tasks")) return [{ id: TASK }];
    return undefined;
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

function received(ref: string, requestHash: string): Record<string, unknown> {
  return {
    source: "api", external_ref: ref, trigger: "manual", objective: "fix the fixture",
    target: {
      kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
      base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
    },
    acceptance: { command_id: "test", argv_sha256: HASH },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    limits_snapshot: limits(), worker_kind: "mock", sandbox_kind: "worktree",
    flags_snapshot: {
      "worker.real": false, "sandbox.container": false, "review.llm": false,
      "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
    },
    evidence: [], mock_output: null, request_hash: requestHash,
  };
}

function goalDraft(ref: string, requestHash = HASH): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received", payload: received(ref, requestHash),
  };
}

function evidenced(ref: string, sha: string, requestHash = HASH): Record<string, unknown> {
  return { ...goalDraft(ref, requestHash), payload: { ...received(ref, requestHash), evidence: [`artifact:${sha}`] } };
}

function taskEvent(idem: string, cause: string): Record<string, unknown> {
  return {
    type: "task.created", v: 1, actor: "host", task_id: TASK, causation_id: cause, idem_key: idem,
    payload: {
      task_id: TASK, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "do the task", scope_globs: ["src/**"], attempt: 1, retry_of: null,
      workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

async function writeOwned(tx: Tx, cause: string): Promise<void> {
  await tx.appendEvents([taskEvent(`created:${cause}`, cause)]);
  await tx.updateGoalProjection({ needs_turn: false });
  await tx.advanceCursor("scheduler", 2);
  await tx.upsertTaskProjection({
    id: TASK, role: "worker", objective: "do the task", scope_globs: [], state: "pending",
  });
}

it("R6-05 the task upsert returns the written id", async () => {
  const sql = await importOrFail<string>("src/infra/store/postgres/sql.ts", "SQL_UPSERT_TASK");
  expect(sql).toContain("RETURNING id");
});

it("R6-05 artifact_refs.kind is limited to the six artifact kinds", () => {
  const sql = readFileSync(repoPath("migrations/0001_init.sql"), "utf8");
  const body = sql.slice(sql.indexOf("CREATE TABLE artifact_refs"), sql.indexOf("CREATE TABLE operator_audit"));
  expect(body).toContain("CHECK (kind IN ('ci_log', 'diff', 'argv', 'context', 'trace', 'worker_output'))");
});

it("R6-05 a missed task insert rolls the event and cursor back", async () => {
  const db = new Client("miss");
  hold(db);
  const prior = db.handler;
  db.handler = (sql, params) => {
    if (sql.includes("INSERT INTO tasks")) return [];
    return prior(sql, params);
  };
  const store = await bind(db);
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => writeOwned(tx, CAUSE))).rejects.toMatchObject({
    name: "ProjectionMismatch",
    goal_id: GOAL,
    errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
  });
  expect(db.sentEvent).toBe(true);
  expect(db.sentCursor).toBe(true);
  expect(db.committed).toBe(false);
  expect(db.rolled).toBe(true);
});

it("R6-05 two goals that both pass the empty owner check cannot both commit the task", async () => {
  const left = new Client("left");
  const right = new Client("right");
  const owners = new Map<string, string>();
  const waiters: Array<(rows: Record<string, unknown>[]) => void> = [];
  const arm = (client: Client): void => {
    client.handler = (sql, params) => {
      if (sql.includes("pg_backend_pid")) return [{ pid: client.name === "left" ? 11 : 12 }];
      if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) {
        const id = typeof params[0] === "string" ? params[0] : GOAL;
        return [goalRow(id)];
      }
      if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
      if (sql.includes("FROM tasks") && sql.includes("FOR UPDATE")) {
        return new Promise((resolve) => {
          waiters.push(resolve);
          if (waiters.length < 2) return;
          const ready = waiters.splice(0);
          for (const resume of ready) resume([]);
        });
      }
      if (sql.includes("INSERT INTO tasks")) {
        const id = params[1];
        const goal = params[2];
        const existing = typeof id === "string" ? owners.get(id) : undefined;
        if (typeof goal === "string" && existing !== undefined && existing !== goal) return [];
        if (typeof id === "string" && typeof goal === "string") owners.set(id, goal);
        return [{ id }];
      }
      return undefined;
    };
  };
  arm(left);
  arm(right);
  const store = await bind(new Client("main"), {}, leaseOf({
    general: [left, right], bypass: [new Client("bypass")], stop: [new Client("stop")], cancel: [new Client("cancel")],
  }));
  const settled = await Promise.allSettled([
    store.withGoalTx(GOAL, LEASE, (tx) => writeOwned(tx, CAUSE)),
    store.withGoalTx(GOAL_B, LEASE, (tx) => writeOwned(tx, CAUSE)),
  ]);
  const rejected = settled.filter((item) => item.status === "rejected");
  const fulfilled = settled.filter((item) => item.status === "fulfilled");
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  const reason = rejected[0]?.status === "rejected" ? rejected[0].reason : undefined;
  expect(reason).toMatchObject({
    name: "ProjectionMismatch",
    errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
  });
  const loser = reason !== null && typeof reason === "object" && "goal_id" in reason ? reason.goal_id : "";
  const winner = [left, right].find((client) => client.committed);
  const rolled = [left, right].find((client) => client.rolled);
  expect(winner?.goalId).not.toBe("");
  expect(winner?.goalId).not.toBe(loser);
  expect(rolled?.goalId).toBe(loser);
  expect(left.sentEvent && right.sentEvent).toBe(true);
  expect(left.sentCursor && right.sentCursor).toBe(true);
  expect(owners.get(TASK)).toBe(winner?.goalId);
  expect(owners.get(TASK)).not.toBe(loser);
});

it("R6-05 createGoal rejects a diff ref and a secret kind before any goal row", async () => {
  const db = new Client("kinds");
  const store = await bind(db);
  const blob = await store.putBlob(new TextEncoder().encode("evidence-body"));
  await expect(store.createGoal({
    draft: evidenced("diff-ref", blob.sha256),
    artifacts: [{ kind: "diff", sha256: blob.sha256 }],
  }, { max_active: 4 })).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/kind", code: "invalid" }],
  });
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO goals"))).toBe(false);
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO artifact_refs"))).toBe(false);

  const secretDb = new Client("secret-kind");
  const secretStore = await bind(secretDb, { known_secrets: [SECRET] });
  const secretBlob = await secretStore.putBlob(new TextEncoder().encode("evidence-body"));
  let leaked = "";
  try {
    await secretStore.createGoal({
      draft: evidenced("secret-ref", secretBlob.sha256, HASH2),
      artifacts: [{ kind: SECRET, sha256: secretBlob.sha256 }],
    }, { max_active: 4 });
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/kind", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(JSON.stringify(secretDb.calls)).not.toContain(SECRET);
  expect(secretDb.calls.some((call) => call.sql.includes("INSERT INTO goals"))).toBe(false);
});

it("R6-05 putArtifact rejects a secret kind and still accepts trace", async () => {
  const db = new Client("artifact");
  hold(db);
  const store = await bind(db, { known_secrets: [SECRET] });
  let leaked = "";
  try {
    await store.putArtifact(GOAL, SECRET, new TextEncoder().encode("body"));
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/kind", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  await expect(store.putArtifact(GOAL, "nope", new TextEncoder().encode("body"))).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/kind", code: "invalid" }],
  });
});

it("R6-05 a projection rejects an unknown size, state, phase, and a secret size", async () => {
  const db = new Client("projection");
  hold(db);
  const store = await bind(db, { known_secrets: [SECRET] });
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({ size: "huge" }))).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/size", code: "invalid" }],
  });
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({ state: "not-a-state" }))).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/state", code: "invalid" }],
  });
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({ phase: "nope", state: "working" }))).rejects.toMatchObject({
    name: "InvalidEvent",
    errors: [{ path: "/phase", code: "invalid" }],
  });
  let leaked = "";
  try {
    await store.withGoalTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({ size: SECRET }));
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/size", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  expect(db.calls.some((call) => call.sql.startsWith("UPDATE goals SET"))).toBe(false);
  await store.withGoalTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({ state: "working", size: "small", phase: "plan" }));
  expect(db.calls.some((call) => call.sql.startsWith("UPDATE goals SET") && call.params.includes("working"))).toBe(true);
});

it("R6-05 a task row rejects a bad role, state, and failure before insert", async () => {
  const db = new Client("task");
  hold(db);
  const store = await bind(db);
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => tx.upsertTaskProjection({
    id: TASK, role: "boss", objective: "do the task",
  }))).rejects.toMatchObject({ name: "InvalidEvent", errors: [{ path: "/role", code: "invalid" }] });
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => tx.upsertTaskProjection({
    id: TASK, state: "nope", objective: "do the task",
  }))).rejects.toMatchObject({ name: "InvalidEvent", errors: [{ path: "/state", code: "invalid" }] });
  await expect(store.withGoalTx(GOAL, LEASE, (tx) => tx.upsertTaskProjection({
    id: TASK, failure: "exploded", objective: "do the task",
  }))).rejects.toMatchObject({ name: "InvalidEvent", errors: [{ path: "/failure", code: "invalid" }] });
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO tasks"))).toBe(false);
  await store.withGoalTx(GOAL, LEASE, (tx) => tx.upsertTaskProjection({
    id: TASK, role: "worker", step_id: null, plan_version: 0, executor: "mock",
    objective: "x", scope_globs: [], state: "pending", attempt: 1, retry_of: null, result: null, failure: null,
  }));
  const inserted = db.calls.find((call) => call.sql.includes("INSERT INTO tasks"));
  expect(inserted?.params[8]).toBe(JSON.stringify([]));
  expect(inserted?.params[5]).toBe(0);
});

it("R6-05 an emergency task upsert is still refused before validation", async () => {
  const db = new Client("emergency");
  hold(db);
  const store = await bind(db);
  await expect(store.withEmergencyTx(GOAL, LEASE, (tx) => tx.upsertTaskProjection({
    id: "not-a-task", state: "nope", objective: "",
  }))).rejects.toMatchObject({ name: "EntryNotAllowed" });
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO tasks"))).toBe(false);
});

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown>; artifacts?: readonly { kind: string; sha256: string }[] },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown>; events: Array<Record<string, unknown>> }>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
  getTask(taskId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<Array<Record<string, unknown>>>;
  listGoalsToAdvance(holder: string, limit: number): Promise<string[]>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => Promise<unknown>): Promise<unknown>;
  withEmergencyTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => Promise<unknown>): Promise<unknown>;
}

async function openFake(config: Record<string, unknown> = {}, hooks?: { beforeCommit?: () => Promise<void> }): Promise<FakeStore> {
  const loaded = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = loaded["EventStoreFactory"] as {
    create(kind: string, next: unknown, options?: unknown): FakeStore;
  };
  const store = hooks === undefined ? factory.create("fake", config) : factory.create("fake", config, { hooks });
  await store.start();
  return store;
}

async function leaseFor(store: FakeStore, goalId: string): Promise<{ holder: string; epoch: number }> {
  const got = await store.acquireLease(goalId, "h1", 60_000);
  if (got === null) throw new Error("lease was not granted");
  return { holder: "h1", epoch: got.epoch };
}

it("R6-05 the in-memory store lets only one of two racing goals keep a new task", async () => {
  let waiting = 0;
  let opened = false;
  const queued: Array<() => void> = [];
  const store = await openFake({}, {
    beforeCommit: () => {
      waiting += 1;
      if (waiting >= 2 && !opened) {
        opened = true;
        for (const resume of queued.splice(0)) resume();
        return Promise.resolve();
      }
      if (opened) return Promise.resolve();
      return new Promise((resolve) => {
        queued.push(resolve);
      });
    },
  });
  try {
    const first = await store.createGoal({ draft: goalDraft("a", HASH) }, { max_active: 2 });
    const second = await store.createGoal({ draft: goalDraft("b", HASH2) }, { max_active: 2 });
    const goalA = first.goal["goal_id"];
    const goalB = second.goal["goal_id"];
    const causeA = first.events[0]?.["id"];
    const causeB = second.events[0]?.["id"];
    if (typeof goalA !== "string" || typeof goalB !== "string" || typeof causeA !== "string" || typeof causeB !== "string") {
      throw new Error("goal ids missing");
    }
    const leaseA = await leaseFor(store, goalA);
    const leaseB = await leaseFor(store, goalB);
    const settled = await Promise.allSettled([
      store.withGoalTx(goalA, leaseA, (tx) => writeOwned(tx, causeA)),
      store.withGoalTx(goalB, leaseB, (tx) => writeOwned(tx, causeB)),
    ]);
    const rejected = settled.filter((item) => item.status === "rejected");
    expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = rejected[0]?.status === "rejected" ? rejected[0].reason : undefined;
    expect(reason).toMatchObject({
      name: "ProjectionMismatch",
      errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
    });
    const loser = reason !== null && typeof reason === "object" && "goal_id" in reason && typeof reason.goal_id === "string"
      ? reason.goal_id
      : "";
    const task = await store.getTask(TASK);
    expect(task?.["goal_id"]).not.toBe(loser);
    expect(task?.["goal_id"] === goalA || task?.["goal_id"] === goalB).toBe(true);
    const advancing = await store.listGoalsToAdvance("h1", 10);
    expect(advancing).toContain(loser);
    expect(advancing).not.toContain(String(task?.["goal_id"]));
    const loserEvents = await store.readEvents(loser, 0, 10);
    expect(loserEvents.some((event) => event["type"] === "task.created")).toBe(false);
    const winnerEvents = await store.readEvents(String(task?.["goal_id"]), 0, 10);
    expect(winnerEvents.some((event) => event["type"] === "task.created")).toBe(true);
  } finally {
    await store.dispose();
  }
});

it("R6-05 the in-memory createGoal keeps ci_log and rejects diff and a secret kind", async () => {
  const store = await openFake({ knownSecrets: [SECRET] });
  try {
    const blob = await store.putBlob(new TextEncoder().encode("evidence-body"));
    await expect(store.createGoal({
      draft: evidenced("diff-ref", blob.sha256),
      artifacts: [{ kind: "diff", sha256: blob.sha256 }],
    }, { max_active: 4 })).rejects.toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/kind", code: "invalid" }],
    });
    const kept = await store.createGoal({
      draft: evidenced("diff-ref", blob.sha256),
      artifacts: [{ kind: "ci_log", sha256: blob.sha256 }],
    }, { max_active: 4 });
    expect(kept.created).toBe(true);
    let leaked = "";
    try {
      await store.createGoal({
        draft: evidenced("secret-ref", blob.sha256, HASH2),
        artifacts: [{ kind: SECRET, sha256: blob.sha256 }],
      }, { max_active: 4 });
    } catch (error) {
      leaked = JSON.stringify(error);
      expect(error).toMatchObject({
        name: "InvalidEvent",
        errors: [{ path: "/kind", code: "secret_in_structural_field" }],
      });
    }
    expect(leaked).not.toContain(SECRET);
    expect(await store.listGoalsToAdvance("h1", 10)).not.toContain(undefined);
    const listed = await store.listGoalsToAdvance("h1", 10);
    expect(listed).toContain(kept.goal["goal_id"]);
    expect(listed).toHaveLength(1);
  } finally {
    await store.dispose();
  }
});

it("R6-05 the in-memory putArtifact accepts trace and rejects nope and a secret", async () => {
  const store = await openFake({ knownSecrets: [SECRET] });
  try {
    const created = await store.createGoal({ draft: goalDraft("art", HASH) }, { max_active: 2 });
    const goalId = created.goal["goal_id"];
    if (typeof goalId !== "string") throw new Error("goal id missing");
    const written = await store.putArtifact(goalId, "trace", new TextEncoder().encode("trace-body"));
    expect(await store.getArtifact(goalId, written.sha256)).toEqual(new TextEncoder().encode("trace-body"));
    await expect(store.putArtifact(goalId, "nope", new TextEncoder().encode("no"))).rejects.toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/kind", code: "invalid" }],
    });
    let leaked = "";
    try {
      await store.putArtifact(goalId, SECRET, new TextEncoder().encode("hidden"));
    } catch (error) {
      leaked = JSON.stringify(error);
      expect(error).toMatchObject({
        name: "InvalidEvent",
        errors: [{ path: "/kind", code: "secret_in_structural_field" }],
      });
    }
    expect(leaked).not.toContain(SECRET);
  } finally {
    await store.dispose();
  }
});

it("R6-05 the in-memory projection and task enums fail closed", async () => {
  const store = await openFake({ knownSecrets: [SECRET] });
  try {
    const created = await store.createGoal({ draft: goalDraft("enum", HASH) }, { max_active: 2 });
    const goalId = created.goal["goal_id"];
    if (typeof goalId !== "string") throw new Error("goal id missing");
    const lease = await leaseFor(store, goalId);
    await expect(store.withGoalTx(goalId, lease, (tx) => tx.updateGoalProjection({ size: "huge" }))).rejects.toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/size", code: "invalid" }],
    });
    let leaked = "";
    try {
      await store.withGoalTx(goalId, lease, (tx) => tx.updateGoalProjection({ outcome: SECRET }));
    } catch (error) {
      leaked = JSON.stringify(error);
      expect(error).toMatchObject({
        name: "InvalidEvent",
        errors: [{ path: "/outcome", code: "secret_in_structural_field" }],
      });
    }
    expect(leaked).not.toContain(SECRET);
    await expect(store.withGoalTx(goalId, lease, (tx) => tx.upsertTaskProjection({
      id: TASK, role: "boss", objective: "do the task",
    }))).rejects.toMatchObject({ name: "InvalidEvent", errors: [{ path: "/role", code: "invalid" }] });
    expect(await store.getTask(TASK)).toBeNull();
    await store.withGoalTx(goalId, lease, (tx) => tx.upsertTaskProjection({
      id: TASK, state: "pending", objective: "do the task", scope_globs: [],
    }));
    expect(await store.getTask(TASK)).toMatchObject({ goal_id: goalId, state: "pending", objective: "do the task" });
    await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.upsertTaskProjection({
      id: TASK, objective: "no",
    }))).rejects.toMatchObject({ name: "EntryNotAllowed" });
  } finally {
    await store.dispose();
  }
});
