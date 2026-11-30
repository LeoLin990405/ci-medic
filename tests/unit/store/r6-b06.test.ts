// A commit hook can still revoke the lease or abort the caller. Fake kill of one
// goal must register, stop live workers, and leave the global kill methods
// unavailable. A review rejection needs a start trace. Dispose must end a
// listen socket that is stuck inside LISTEN.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const NOW = Date.parse("2026-11-28T00:00:00.000Z");
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const STOP = "o_01JD00000000000000000000B1";
const REVIEW = "o_01JD00000000000000000000B2";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const ACTOR = "operator:operator";
const SECRET = "SyntheticSecretValue";
const CHECKS = [
  "fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted", "no_secrets_in_diff",
] as const;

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
  updateGoalProjection(patch: { needs_turn?: boolean }): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  revokeLease(goalId: string, holder: string, epoch: number): Promise<{ epoch: number }>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>, opts?: { signal?: { aborted: boolean } }): Promise<T>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<Record<string, unknown>[]>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  failCommand(outboxId: string, token: string, failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; state?: string }>;
  findCommandByIdemKey(key: string): Promise<Record<string, unknown> | null>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<{ goal_ids: string[] }>;
  takeOverForKill(goalId: string, killId: string, taker: string): Promise<unknown>;
  resumeKill(killId: string): Promise<unknown>;
  listIncompleteKills(): Promise<unknown>;
}

interface PgStore {
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<unknown>, opts?: { signal?: { aborted: boolean } }): Promise<unknown>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
}

interface AuditRow {
  role: string;
  action: string;
  target: string;
  request_id: string;
  kill_id: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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

function reviewPayload(): Record<string, unknown> {
  return {
    task_id: TASK, mode: "step", target_task_ids: [TASK2], plan_version: 0,
    base: { kind: "fixture", commit: BASE }, head: HEAD, diff_artifacts: [`artifact:${HASH}`],
    scope_globs: ["src/**"], acceptance: { command_id: "test", argv_sha256: HASH },
  };
}

function reviewChecks(): Record<string, unknown>[] {
  return CHECKS.map((id) => ({
    id,
    ok: id !== "fresh_clone_tests",
    detail: id === "fresh_clone_tests" ? "interrupted; not rerun" : `check ${id} ok`,
  }));
}

function reviewRejected(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "review.rejected", v: 1, actor: "reviewer", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:review.result`,
    payload: {
      task_id: TASK, outbox_id: outbox, target_task_ids: [TASK2], mode: "step", plan_version: 0, head: HEAD,
      checks: reviewChecks(), failed: ["fresh_clone_tests"], outcome: "checks_failed",
    },
  };
}

function reviewStarted(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "review.started", v: 1, actor: "reviewer", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:review.started`,
    payload: { task_id: TASK, outbox_id: outbox, target_task_ids: [TASK2], mode: "step", plan_version: 0, head: HEAD },
  };
}

function exited(outbox: string, task: string, cause: string): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: task, causation_id: cause,
    idem_key: `${outbox}:worker.exited`,
    payload: { task_id: task, outbox_id: outbox, exit_code: null, signal: null, reason: "exited", duration_ms: 0, detail: "" },
  };
}

function killMeta(target: string, actor = ACTOR): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target, request_id: REQUEST, kill_id: KILL },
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

function typesOf(events: readonly Record<string, unknown>[], type: string): Record<string, unknown>[] {
  return events.filter((event) => event["type"] === type);
}

async function openFake(config: Record<string, unknown> = {}, hooks?: { beforeCommit?: () => Promise<void> }): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown, options?: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const options = hooks === undefined ? undefined : { hooks };
  const store = loaded.EventStoreFactory.create("fake", { clock: { now: () => NOW }, ...config }, options);
  await store.start();
  return store;
}

async function leased(ref: string, hooks?: { beforeCommit?: () => Promise<void> }, config: Record<string, unknown> = {}): Promise<{ store: FakeStore; goalId: string; lease: { holder: string; epoch: number }; cause: string }> {
  const store = await openFake(config, hooks);
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, cause };
}

async function bindPg(db: Client, hooks?: { beforeCommit?: () => void }): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Client, config: unknown, hooks: typeof hooks, listen: undefined) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r6-b06"), host_id: "host-a" }, hooks, undefined);
  return store;
}

function arm(db: Client, live: () => boolean): void {
  db.handler = (sql) => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 4 }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: live() }];
    return undefined;
  };
}

it("R6 a lease revoked inside beforeCommit does not commit the fake write", async () => {
  let goalId = "";
  let epoch = 0;
  let store: FakeStore | undefined;
  try {
    const opened = await leased("fence-lease", {
      beforeCommit: async () => {
        if (store === undefined) throw new Error("store missing");
        await store.revokeLease(goalId, "h1", epoch);
      },
    });
    store = opened.store;
    goalId = opened.goalId;
    epoch = opened.lease.epoch;
    await expect(store.withGoalTx(goalId, opened.lease, async (tx) => {
      await tx.updateGoalProjection({ needs_turn: false });
    })).rejects.toMatchObject({ name: "LeaseLost" });
    expect((await store.getGoal(goalId))?.["needs_turn"]).toBe(true);
  } finally {
    await store?.dispose();
  }
});

it("R6 an abort inside beforeCommit does not commit the fake write", async () => {
  const signal = { aborted: false };
  const { store, goalId, lease } = await leased("fence-abort", {
    beforeCommit: async () => {
      signal.aborted = true;
    },
  });
  try {
    await expect(store.withGoalTx(goalId, lease, async (tx) => {
      await tx.updateGoalProjection({ needs_turn: false });
    }, { signal })).rejects.toMatchObject({ name: "Aborted" });
    expect((await store.getGoal(goalId))?.["needs_turn"]).toBe(true);
  } finally {
    await store.dispose();
  }
});

it("R6 a lease revoked inside beforeCommit rolls the postgres goal transaction back", async () => {
  const db = new Client();
  let revoked = false;
  arm(db, () => !revoked);
  const store = await bindPg(db, {
    beforeCommit() {
      revoked = true;
    },
  });
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran")).rejects.toMatchObject({ name: "LeaseLost" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R6 an abort inside beforeCommit rolls the postgres goal transaction back", async () => {
  const db = new Client();
  arm(db, () => true);
  const signal = { aborted: false };
  const store = await bindPg(db, {
    beforeCommit() {
      signal.aborted = true;
    },
  });
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran", { signal })).rejects.toMatchObject({ name: "Aborted" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R6 a single-goal kill stops the live worker, skips an exited one, and a repeat is a no-op", async () => {
  const { store, goalId, lease, cause } = await leased("kill-live");
  try {
    await store.withGoalTx(goalId, lease, async (tx) => {
      await tx.enqueueCommand({ kind: "start_worker", task_id: TASK, payload: startPayload(TASK), idem_key: `start_worker:${TASK}` });
      await tx.enqueueCommand({ kind: "start_worker", task_id: TASK2, payload: startPayload(TASK2), idem_key: `start_worker:${TASK2}` });
    });
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
    if (claimed === undefined) throw new Error("claim missing");
    const exitedOk = await store.completeCommand(String(claimed["outbox_id"]), String(claimed["claim_token"]), [
      exited(String(claimed["outbox_id"]), String(claimed["task_id"]), cause),
    ]);
    expect(exitedOk.ok).toBe(true);
    const live = String(claimed["task_id"]) === TASK ? TASK2 : TASK;
    const gone = live === TASK ? TASK2 : TASK;
    let signals = 0;
    await store.subscribe("commands_ready", () => {
      signals += 1;
    });
    await expect(store.requestKill(goalId, ACTOR, KILL, killMeta(goalId))).resolves.toEqual({ goal_ids: [goalId] });
    expect((await store.getGoal(goalId))?.["kill_requested"]).toBe(true);
    const events = await store.readEvents(goalId, 0, 40);
    const kills = typesOf(events, "operator.kill");
    expect(kills).toHaveLength(1);
    expect(kills[0]).toMatchObject({
      actor: ACTOR,
      idem_key: `kill:${KILL}`,
      payload: { scope: "goal", request_id: REQUEST, kill_id: KILL },
    });
    const queued = typesOf(events, "outbox.enqueued");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.["payload"]).toMatchObject({ kind: "stop_worker", task_id: live });
    expect(await store.findCommandByIdemKey(`stop_worker:${live}:kill`)).toMatchObject({
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 2000 },
    });
    expect(await store.findCommandByIdemKey(`stop_worker:${gone}:kill`)).toBeNull();
    expect(signals).toBeGreaterThan(0);
    const auditsOf = await importOrFail<(store: object) => readonly AuditRow[]>("src/infra/store/fake/engine.ts", "operatorAudits");
    expect(auditsOf(store)).toEqual([
      { role: "operator", action: "goal_kill", target: goalId, request_id: REQUEST, kill_id: KILL },
    ]);
    await expect(store.requestKill(goalId, ACTOR, KILL, killMeta(goalId))).resolves.toEqual({ goal_ids: [goalId] });
    expect(typesOf(await store.readEvents(goalId, 0, 40), "operator.kill")).toHaveLength(1);
    expect(auditsOf(store)).toHaveLength(1);
    await expect(store.requestKill(goalId, "operator:admin", KILL, killMeta(goalId, "operator:admin"))).rejects.toMatchObject({
      name: "IdempotencyConflict",
      kill_id: KILL,
    });
    expect(typesOf(await store.readEvents(goalId, 0, 40), "operator.kill")).toHaveLength(1);
  } finally {
    await store.dispose();
  }
});

it("R6 an incomplete single-goal kill runs the member write again", async () => {
  let armed = false;
  let thrown = false;
  const { store, goalId, lease } = await leased("kill-retry", {
    beforeCommit: async () => {
      if (!armed || thrown) return;
      thrown = true;
      throw new Error("kill member down");
    },
  });
  try {
    await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
      kind: "start_worker", task_id: TASK, payload: startPayload(TASK), idem_key: `start_worker:${TASK}`,
    }));
    armed = true;
    await expect(store.requestKill(goalId, ACTOR, KILL, killMeta(goalId))).rejects.toThrow(/kill member down/);
    expect((await store.getGoal(goalId))?.["kill_requested"]).toBe(false);
    expect(typesOf(await store.readEvents(goalId, 0, 20), "operator.kill")).toHaveLength(0);
    await expect(store.requestKill(goalId, ACTOR, KILL, killMeta(goalId))).resolves.toEqual({ goal_ids: [goalId] });
    expect((await store.getGoal(goalId))?.["kill_requested"]).toBe(true);
    expect(typesOf(await store.readEvents(goalId, 0, 20), "operator.kill")).toHaveLength(1);
    expect(await store.findCommandByIdemKey(`stop_worker:${TASK}:kill`)).toMatchObject({ payload: { reason: "kill", grace_ms: 2000 } });
  } finally {
    await store.dispose();
  }
});

it("R6 a known secret in a kill actor is rejected before a fake kill is stored", async () => {
  const { store, goalId } = await leased("kill-secret", undefined, { knownSecrets: [SECRET] });
  try {
    const error = await store.requestKill(goalId, SECRET, KILL, {
      request_id: REQUEST,
      audit: { role: "operator", action: "goal_kill", target: goalId, request_id: REQUEST, kill_id: KILL },
    }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toMatchObject({ name: "InvalidEvent" });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect((await store.getGoal(goalId))?.["kill_requested"]).toBe(false);
  } finally {
    await store.dispose();
  }
});

it("R6 global kill, takeover, resume, and incomplete listing stay unavailable", async () => {
  const { store, goalId } = await leased("kill-hold");
  try {
    await expect(store.requestKill("*", ACTOR, KILL, killMeta("*"))).rejects.toMatchObject({ name: "StoreUnavailable" });
    await expect(store.takeOverForKill(goalId, KILL, "h1")).rejects.toMatchObject({ name: "StoreUnavailable" });
    await expect(store.resumeKill(KILL)).rejects.toMatchObject({ name: "StoreUnavailable" });
    await expect(store.listIncompleteKills()).rejects.toMatchObject({ name: "StoreUnavailable" });
    expect((await store.getGoal(goalId))?.["kill_requested"]).toBe(false);
  } finally {
    await store.dispose();
  }
});

function stopRows(traced: boolean): (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined {
  return (sql, params) => {
    if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [{
        id: STOP, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
        claim_token: TOKEN, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
        last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
        last_claim_token: null, idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK },
        fingerprint: "fp", rearm_count: 0, fresh: true,
      }];
    }
    if (sql.includes("kind = $3") && params[2] === "run_review") {
      return [{
        id: REVIEW, goal_id: GOAL, task_id: TASK, kind: "run_review", state: "dead",
        error_code: "claims_exhausted", spawn_intent_at: null, idem_key: `run_review:${TASK}`,
      }];
    }
    if (sql.includes("type = $2")) return traced && params[1] === "review.started" ? [{ ok: 1 }] : [];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    return undefined;
  };
}

it("R6 a stop cannot reject a review that never started", async () => {
  const db = new Client();
  db.handler = stopRows(false);
  const store = await bindPg(db);
  await expect(store.completeCommand(STOP, TOKEN, [reviewRejected(REVIEW, CAUSE)])).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "review.rejected")).toBe(false);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R6 a persisted review.started lets the stop reject the exhausted review", async () => {
  const db = new Client();
  db.handler = stopRows(true);
  const store = await bindPg(db);
  await expect(store.completeCommand(STOP, TOKEN, [reviewRejected(REVIEW, CAUSE)])).resolves.toMatchObject({ ok: true });
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "review.rejected")).toBe(true);
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
});

it("R6 the fake store rejects a review result when the review never started", async () => {
  const { store, goalId, lease, cause } = await leased("review-untraced");
  try {
    await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
      kind: "run_review", task_id: TASK, payload: reviewPayload(), idem_key: `run_review:${TASK}`,
    }));
    const [review] = await store.claimCommands({ holder: "a", kinds: ["run_review"], limit: 1, lease_ms: 60_000 });
    if (review === undefined) throw new Error("review claim missing");
    const reviewId = String(review["outbox_id"]);
    await expect(store.failCommand(reviewId, String(review["claim_token"]), {
      dead: { error_code: "claims_exhausted", error: "cap" },
    })).resolves.toMatchObject({ ok: true, state: "dead" });
    await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    }));
    const [stop] = await store.claimCommands({ holder: "s", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
    if (stop === undefined) throw new Error("stop claim missing");
    await expect(store.completeCommand(String(stop["outbox_id"]), String(stop["claim_token"]), [
      reviewRejected(reviewId, cause),
    ])).rejects.toMatchObject({ name: "InvalidEvent" });
    expect(typesOf(await store.readEvents(goalId, 0, 30), "review.rejected")).toHaveLength(0);
  } finally {
    await store.dispose();
  }
});

it("R6 the fake store accepts a review rejection after review.started", async () => {
  const { store, goalId, lease, cause } = await leased("review-traced");
  try {
    await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
      kind: "run_review", task_id: TASK, payload: reviewPayload(), idem_key: `run_review:${TASK}`,
    }));
    let reviewId = "";
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const [claimed] = await store.claimCommands({ holder: "a", kinds: ["run_review"], limit: 1, lease_ms: 60_000 });
      if (claimed === undefined) throw new Error(`review claim ${String(attempt)} missing`);
      reviewId = String(claimed["outbox_id"]);
      if (attempt === 0) await store.appendCommandEvents(reviewId, String(claimed["claim_token"]), [reviewStarted(reviewId, cause)]);
      const failed = await store.failCommand(reviewId, String(claimed["claim_token"]), { retry_in_ms: 0, error: "tired" });
      if (attempt < 3) expect(failed.state).toBe("pending");
      else expect(failed).toMatchObject({ ok: true, state: "dead" });
    }
    const stop = await store.findCommandByIdemKey(`stop_worker:${TASK}`);
    if (stop === null) throw new Error("stop missing");
    const [claimedStop] = await store.claimCommands({ holder: "s", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
    if (claimedStop === undefined) throw new Error("stop claim missing");
    await expect(store.completeCommand(String(claimedStop["outbox_id"]), String(claimedStop["claim_token"]), [
      reviewRejected(reviewId, cause),
    ])).resolves.toMatchObject({ ok: true });
    expect(typesOf(await store.readEvents(goalId, 0, 40), "review.rejected")).toHaveLength(1);
  } finally {
    await store.dispose();
  }
});

class QuietListen {
  readonly handlers = new Map<string, (...args: unknown[]) => unknown>();

  async query(): Promise<{ rows: Record<string, unknown>[] }> {
    return { rows: [] };
  }

  on(event: string, listener: (...args: unknown[]) => unknown): void {
    this.handlers.set(event, listener);
  }
}

class HungListen {
  readonly sql: string[] = [];
  ended = false;
  listenPending = false;
  private settle: (() => void) | undefined;
  private fail: ((error: Error) => void) | undefined;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (sql === "LISTEN goal_events") {
      this.listenPending = true;
      await new Promise<void>((resolve, reject) => {
        this.settle = resolve;
        this.fail = reject;
      });
    }
    return { rows: [] };
  }

  async connect(): Promise<void> {
    return undefined;
  }

  on(): void {
    return undefined;
  }

  async end(): Promise<void> {
    this.ended = true;
    const fail = this.fail;
    this.fail = undefined;
    this.settle = undefined;
    fail?.(new Error("listen ended"));
  }

  release(): void {
    const settle = this.settle;
    this.settle = undefined;
    this.fail = undefined;
    settle?.();
  }
}

it("R6 dispose ends a listen client blocked inside LISTEN", async () => {
  const bindPostgres = await importOrFail<
    (
      store: object,
      client: Client,
      config: unknown,
      hooks: undefined,
      listen: QuietListen,
      lane: undefined,
      host: { factory: () => HungListen },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>("src/infra/store/postgres.ts", "disposePostgres");
  const created: HungListen[] = [];
  const original = new QuietListen();
  const store = {};
  bindPostgres(store, new Client(), { tenant_id: "default", data_dir: tmp("r6-listen"), host_id: "host-a" }, undefined, original, undefined, {
    factory: () => {
      const hung = new HungListen();
      created.push(hung);
      return hung;
    },
  });
  const bound = store as { subscribe(channel: "goal_events", onSignal: () => void): Promise<() => void> };
  await bound.subscribe("goal_events", () => undefined);
  const onEnd = original.handlers.get("end");
  if (onEnd === undefined) throw new Error("end handler missing");
  const recovery = Promise.resolve(onEnd());
  const start = Date.now();
  while (created[0]?.listenPending !== true && Date.now() - start < 1000) await sleep(5);
  expect(created[0]?.listenPending).toBe(true);
  const dispose = disposePostgres(store);
  try {
    const winner = await Promise.race([
      dispose.then(() => "done" as const),
      sleep(300).then(() => "timeout" as const),
    ]);
    expect(winner).toBe("done");
    expect(created[0]?.ended).toBe(true);
  } finally {
    created[0]?.release();
    await Promise.race([dispose.then(() => undefined, () => undefined), sleep(2000)]);
    await Promise.race([recovery.then(() => undefined, () => undefined), sleep(2000)]);
  }
});
