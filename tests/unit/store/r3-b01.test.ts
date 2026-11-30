// Exclusive leases: three stop/emergency transactions must not share a session,
// and stop work must not wait behind a goal-row transaction.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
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

type Rows = Record<string, unknown>[];

interface Mark {
  session: string;
  word: "BEGIN" | "COMMIT" | "ROLLBACK";
  at: number;
}

class Session {
  readonly calls: Call[] = [];
  readonly tx: Mark["word"][] = [];
  depth = 0;
  maxDepth = 0;
  interleaved = false;
  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows> | undefined = () => undefined;

  constructor(readonly name: string, private readonly timeline: Mark[]) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const word = sql.trim().split(/\s+/)[0] ?? "";
    if (word === "BEGIN" || word === "COMMIT" || word === "ROLLBACK") {
      this.timeline.push({ session: this.name, word, at: this.timeline.length });
      this.tx.push(word);
      if (word === "BEGIN") {
        if (this.depth !== 0) this.interleaved = true;
        this.depth += 1;
        this.maxDepth = Math.max(this.maxDepth, this.depth);
      } else if (this.depth !== 1) {
        this.interleaved = true;
      } else {
        this.depth -= 1;
      }
    }
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface Held {
  client: Session;
  release(): void;
}

interface Store {
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<unknown>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  assertCommandLive(outboxId: string, token: string, opts?: { lock?: boolean }): Promise<{ live: boolean }>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<unknown>;
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal },
  ): Promise<T>;
}

function goalRow(id: string = GOAL): Record<string, unknown> {
  return {
    id, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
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
    last_claim_token: null, idem_key: `stop_worker:${TASK}`,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    fingerprint: "fp", rearm_count: 0, fresh: true,
  };
}

function liveRow(): Record<string, unknown> {
  return {
    claim_token: TOKEN, state: "running", goal_id: GOAL, task_id: TASK, fresh: true,
    kill_requested: false, goal_state: "classify",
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

function exclusiveLease(general: Session[], bypass: Session[]): (kind: "general" | "bypass") => Promise<Held> {
  const free: Record<"general" | "bypass", Session[]> = {
    general: [...general],
    bypass: [...bypass],
  };
  const waiters: Record<"general" | "bypass", Array<(client: Session) => void>> = {
    general: [],
    bypass: [],
  };
  return (kind) => new Promise((resolve) => {
    const give = (client: Session): void => {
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

async function bind(store: Store, db: Session, lease: (kind: "general" | "bypass") => Promise<Held>): Promise<void> {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane?: { lease: (kind: "general" | "bypass") => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r3-pool"), host_id: "host-a" }, undefined, undefined, { lease });
}

function settle(work: Promise<unknown>, ms = 100): Promise<"done" | "blocked"> {
  return Promise.race([
    work.then(() => "done" as const, () => "done" as const),
    new Promise<"blocked">((resolve) => {
      setTimeout(() => resolve("blocked"), ms);
    }),
  ]);
}

async function waitWord(timeline: Mark[], word: Mark["word"], ms: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (timeline.some((mark) => mark.word === word)) return true;
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  return timeline.some((mark) => mark.word === word);
}

function armGoal(session: Session): void {
  session.handler = (sql, params) => {
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow(String(params[0] ?? GOAL))];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("pg_backend_pid")) return [{ pid: 42 }];
    if (sql.includes("SKIP LOCKED")) return [];
    if (sql.includes("pg_advisory_xact_lock")) return [{}];
    if (sql.includes("count(*)")) return [{ n: 0 }];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [stopRow()];
    if (sql.includes("JOIN goals")) return [liveRow()];
    return undefined;
  };
}

it("R3-01 three emergency transactions do not interleave on one session", async () => {
  const timeline: Mark[] = [];
  const main = new Session("main", timeline);
  const bypass = [new Session("b0", timeline), new Session("b1", timeline), new Session("b2", timeline)];
  const general = [new Session("g0", timeline), new Session("g1", timeline)];
  let releaseRow: (rows: Rows) => void = () => undefined;
  let stalled = false;
  const handler = (sql: string): Rows | Promise<Rows> | undefined => {
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE") && !sql.includes("SKIP LOCKED") && !stalled) {
      stalled = true;
      return new Promise((resolve) => {
        releaseRow = resolve;
      });
    }
    if (sql.includes("INSERT INTO kill_requests")) throw new Error("kill refused");
    if (sql.includes("SKIP LOCKED")) return [];
    if (sql.includes("pg_advisory_xact_lock")) return [{}];
    if (sql.includes("count(*)")) return [{ n: 0 }];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [stopRow()];
    return undefined;
  };
  for (const session of [main, ...general, ...bypass]) session.handler = handler;
  const store = {} as Store;
  await bind(store, main, exclusiveLease(general, bypass));
  const complete = store.completeCommand(OUTBOX, TOKEN, []).catch(() => undefined);
  const killed = store.requestKill(GOAL, "operator:operator", KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  }).catch(() => undefined);
  const claimed = store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 }).catch(() => undefined);
  const sawRollback = await waitWord(timeline, "ROLLBACK", 150);
  try {
    expect(sawRollback).toBe(true);
    const opened = bypass.filter((session) => session.tx.includes("BEGIN"));
    expect(opened.map((session) => session.name).sort()).toEqual(["b0", "b1", "b2"]);
    for (const session of [...bypass, ...general, main]) {
      expect(session.interleaved).toBe(false);
      expect(session.maxDepth).toBeLessThanOrEqual(1);
    }
    const stall = bypass.find((session) => session.calls.some((call) => (
      call.sql.includes("FROM outbox") && call.sql.includes("FOR UPDATE") && !call.sql.includes("SKIP LOCKED")
    )));
    const rolled = timeline.find((mark) => mark.word === "ROLLBACK");
    const committed = timeline.find((mark) => mark.word === "COMMIT" && mark.session === stall?.name);
    expect(stall).toBeDefined();
    expect(rolled).toBeDefined();
    expect(rolled?.session).not.toBe(stall?.name);
    expect(committed).toBeUndefined();
  } finally {
    releaseRow([stopRow()]);
    await Promise.all([complete, killed, claimed]);
  }
});

it("R3-01 stop work finishes while a goal transaction is held", async () => {
  const timeline: Mark[] = [];
  const main = new Session("main", timeline);
  const general = [new Session("g0", timeline), new Session("g1", timeline)];
  const bypass = [0, 1, 2, 3].map((index) => new Session(`b${index}`, timeline));
  for (const session of [main, ...general, ...bypass]) armGoal(session);
  const store = {} as Store;
  await bind(store, main, exclusiveLease(general, bypass));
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
  const mixed = await settle(store.claimCommands({
    holder: "h1", kinds: ["start_worker", "stop_worker"], limit: 1, lease_ms: 1000,
  }));
  const live = await settle(store.assertCommandLive(OUTBOX, TOKEN));
  const empty = await settle(store.completeCommand(OUTBOX, TOKEN, []));
  release();
  await held;
  expect(stop).toBe("done");
  expect(mixed).toBe("done");
  expect(live).toBe("done");
  expect(empty).toBe("done");
  expect(main.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(false);
  expect(bypass.some((session) => session.calls.some((call) => call.sql.includes("SKIP LOCKED")))).toBe(true);
});

it("R3-01 two goals advance on separate leased connections", async () => {
  const timeline: Mark[] = [];
  const main = new Session("main", timeline);
  const general = [new Session("g0", timeline), new Session("g1", timeline)];
  const bypass = [new Session("b0", timeline)];
  for (const session of [main, ...general, ...bypass]) armGoal(session);
  const store = {} as Store;
  await bind(store, main, exclusiveLease(general, bypass));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let opened = 0;
  let both!: () => void;
  const waiting = new Promise<void>((resolve) => {
    both = resolve;
  });
  const enter = (): Promise<void> => {
    opened += 1;
    if (opened === 2) both();
    return gate;
  };
  const first = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, enter);
  const second = store.withGoalTx(GOAL_B, { holder: "h1", epoch: 1 }, enter);
  const overlapped = await settle(waiting, 150);
  release();
  await Promise.all([first, second]);
  expect(overlapped).toBe("done");
  const used = general.filter((session) => session.tx.includes("BEGIN")).map((session) => session.name).sort();
  expect(used).toEqual(["g0", "g1"]);
});

it("R3-01 createGoal takes a per-tenant admission lock", async () => {
  const timeline: Mark[] = [];
  const main = new Session("main", timeline);
  const general = [new Session("g0", timeline)];
  const bypass = [new Session("b0", timeline)];
  for (const session of [main, ...general, ...bypass]) armGoal(session);
  const store = {} as Store;
  await bind(store, main, exclusiveLease(general, bypass));
  await store.createGoal({ draft: goalDraft("ext-r3") }, { max_active: 8 }).catch(() => undefined);
  const calls = [main, ...general, ...bypass].flatMap((session) => session.calls);
  expect(calls.some((call) => call.sql.includes("LOCK TABLE goals"))).toBe(false);
  expect(calls.some((call) => call.sql.includes("pg_advisory_xact_lock") && call.params[0] === "admission:default")).toBe(true);
});

it("R3-01 cancel uses the bypass pool and a client is not leased twice", async () => {
  const createLeasePool = await importOrFail<
    (clients: Session[]) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const first = new Session("a", []);
  const second = new Session("b", []);
  const lease = createLeasePool([first, second]);
  const heldA = await lease();
  const heldB = await lease();
  expect(new Set([heldA.client, heldB.client]).size).toBe(2);
  let third: Session | undefined;
  const pending = lease().then((held) => {
    third = held.client;
    held.release();
  });
  expect(await settle(pending, 40)).toBe("blocked");
  heldA.release();
  await pending;
  expect(third).toBe(heldA.client);
  heldB.release();

  const timeline: Mark[] = [];
  const main = new Session("main", timeline);
  const general = [new Session("g0", timeline)];
  const bypass = [new Session("b0", timeline)];
  let finishLock: (error?: Error) => void = () => undefined;
  const blocked = new Promise<Rows>((resolve, reject) => {
    finishLock = (error) => (error === undefined ? resolve([goalRow()]) : reject(error));
  });
  const handler = (sql: string, params: readonly unknown[]): Rows | Promise<Rows> | undefined => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 42 }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return blocked;
    if (sql.includes("pg_cancel_backend")) {
      expect(params[0]).toBe(42);
      finishLock(new Error("canceling statement due to user request"));
      return [{ pg_cancel_backend: true }];
    }
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    return undefined;
  };
  for (const session of [main, ...general, ...bypass]) session.handler = handler;
  const store = {} as Store;
  await bind(store, main, exclusiveLease(general, bypass));
  const controller = new AbortController();
  const pendingTx = store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async () => "ran", { signal: controller.signal });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  controller.abort();
  try {
    expect(await settle(pendingTx, 150)).toBe("done");
    expect(bypass[0]?.calls.some((call) => call.sql.includes("pg_cancel_backend") && call.params[0] === 42)).toBe(true);
    expect(general[0]?.calls.some((call) => call.sql.includes("pg_cancel_backend"))).toBe(false);
  } finally {
    finishLock(new Error("released"));
    await pendingTx.catch(() => undefined);
  }
});

it("R3-01 production opens a reserved bypass pool and handles client errors", () => {
  const source = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  expect(source).toContain("bypass");
  expect(source).toContain('.on("error"');
  expect(source).not.toContain("next % lane.length");
});
