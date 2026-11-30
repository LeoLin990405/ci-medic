// R13-06: default unkeyed mode must not treat redacted secret params as a replay.
// Identical non-secret params still replay. Different non-secret params are
// stale. Two calls whose redacted shape matches and whose raw secrets differ
// are stale, and the stored digest is not a hash of the raw secret. A
// replayHmacKey of at least 32 bytes still replays identical raw secrets.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { exitedDraft, newTask, receivedDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const PREFIX = "unkeyed-redacted-unverifiable:";
const SECRET = "s3cret-r13-params";
const OTHER = "other-s3cret-r13";
const KEY = "r13-replay-hmac-key-0123456789abcdef";
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const NOW = "2026-11-28T00:00:00.000Z";
const HASH = "ab".repeat(32);

type Rows = Record<string, unknown>[];
type Failure = { retry_in_ms: number; error: string };

interface Result {
  ok: boolean;
  state?: string;
  replayed?: boolean;
  reason?: string;
}

interface Store {
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<Result>;
  failCommand(outboxId: string, token: string, failure: Failure): Promise<Result>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

class CommandDb {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  state: "running" | "pending" | "done" = "running";
  last_outcome: string | null = null;
  last_params_sha256: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
    if (sql.includes("last_outcome = 'fail'") && sql.includes("claim_token = NULL")) {
      this.state = "pending";
      this.last_outcome = "fail";
      this.last_params_sha256 = text(params[3]);
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("SET state = 'done'")) {
      this.state = "done";
      this.last_outcome = "complete";
      this.last_params_sha256 = text(params[1]);
      return { rows: [{ id: OUTBOX }] };
    }
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: NOW }] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }

  private commandRow(): Record<string, unknown> {
    const running = this.state === "running";
    return {
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
      claim_token: this.state === "pending" ? null : TOKEN, attempts: 1, slot_held: true,
      spawn_intent_at: null, spawn_host: null, last_error: null, error_code: null,
      last_outcome: this.last_outcome, last_params_sha256: this.last_params_sha256,
      last_claim_token: this.state === "pending" ? TOKEN : null,
      idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: running,
    };
  }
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

function exitDraft(detail: string): Record<string, unknown> {
  return exitedDraft({ task: TASK, outbox: OUTBOX, cause: CAUSE }, "exited", { detail });
}

async function openPg(db: CommandDb, extra?: Record<string, unknown>): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: CommandDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts", "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, {
    tenant_id: "default", data_dir: tmp("r13-06"), host_id: "host-a",
    known_secrets: [SECRET, OTHER], ...extra,
  });
  return store;
}

interface FakeStore extends Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: {
    appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
    upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
    enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
  }) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; claim_token: string }>>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
}

async function openFake(extra?: Record<string, unknown>): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => Date.parse(NOW) },
    knownSecrets: [SECRET, OTHER],
    ...extra,
  });
  await store.start();
  return store;
}

interface Claimed {
  goalId: string;
  task: string;
  outbox: string;
  token: string;
}

async function claim(store: FakeStore, ref: string): Promise<Claimed> {
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: ref }) }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const cause = String(created.events[0]?.["id"]);
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  const task = newTask();
  await store.withGoalTx(goalId, { holder: "h1", epoch: granted.epoch }, async (tx) => {
    await tx.appendEvents([taskCreatedDraft(task, cause)]);
    await tx.upsertTaskProjection({
      id: task, goal_id: goalId, role: "worker", step_id: null, plan_version: 0, executor: "mock",
      objective: "fix the off-by-one", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null, result: null, failure: null,
    });
    await tx.enqueueCommand({ kind: "start_worker", task_id: task, payload: startPayload(task), idem_key: `start_worker:${task}` });
  });
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  return { goalId, task, outbox: claimed.outbox_id, token: claimed.claim_token };
}

function fakeExit(command: Claimed, detail: string): Record<string, unknown> {
  return exitedDraft({ task: command.task, outbox: command.outbox, cause: CAUSE }, "exited", { detail });
}

it("R13-06 postgres unkeyed: identical non-secret params replay and different ones are stale", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const first = exitDraft("plain detail");
  expect(await store.completeCommand(OUTBOX, TOKEN, [first])).toEqual({ ok: true });
  expect(db.last_params_sha256?.startsWith(PREFIX)).toBe(false);
  expect(await store.completeCommand(OUTBOX, TOKEN, [first])).toEqual({ ok: true, replayed: true });
  expect(await store.completeCommand(OUTBOX, TOKEN, [exitDraft("other detail")])).toEqual({ ok: false, reason: "stale_claim" });
});

it("R13-06 postgres unkeyed: different raw secrets with one redacted shape are stale_claim", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  expect(await store.completeCommand(OUTBOX, TOKEN, [exitDraft(`failed with ${SECRET}`)])).toEqual({ ok: true });
  const again = await store.completeCommand(OUTBOX, TOKEN, [exitDraft(`failed with ${OTHER}`)]);
  expect(again.replayed).not.toBe(true);
  expect(again).toEqual({ ok: false, reason: "stale_claim" });
  const digest = db.last_params_sha256 ?? "";
  expect(digest.startsWith(PREFIX)).toBe(true);
  expect(digest).not.toBe(sha(SECRET));
  expect(digest).not.toBe(sha(OTHER));
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(OTHER);
});

it("R13-06 postgres unkeyed: a retried fail of a different secret is stale_claim", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const failure: Failure = { retry_in_ms: 5000, error: `retry with ${SECRET}` };
  expect(await store.failCommand(OUTBOX, TOKEN, failure)).toEqual({ ok: true, state: "pending" });
  const again = await store.failCommand(OUTBOX, TOKEN, { retry_in_ms: 5000, error: `retry with ${OTHER}` });
  expect(again.replayed).not.toBe(true);
  expect(again).toEqual({ ok: false, reason: "stale_claim" });
  expect(db.last_params_sha256?.startsWith(PREFIX)).toBe(true);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R13-06 postgres keyed: identical raw secrets replay and different raw secrets are stale", async () => {
  const db = new CommandDb();
  const store = await openPg(db, { replayHmacKey: KEY });
  const draft = exitDraft(`failed with ${SECRET}`);
  expect(await store.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true });
  expect(db.last_params_sha256?.startsWith(PREFIX)).toBe(false);
  expect(db.last_params_sha256).not.toBe(sha(SECRET));
  expect(await store.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true, replayed: true });
  expect(await store.completeCommand(OUTBOX, TOKEN, [exitDraft(`failed with ${OTHER}`)])).toEqual({ ok: false, reason: "stale_claim" });
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R13-06 fake unkeyed: identical non-secret params replay and different ones are stale", async () => {
  const store = await openFake();
  try {
    const command = await claim(store, "r13-plain");
    const draft = fakeExit(command, "plain detail");
    expect(await store.completeCommand(command.outbox, command.token, [draft])).toEqual({ ok: true });
    expect(await store.completeCommand(command.outbox, command.token, [draft])).toEqual({ ok: true, replayed: true });
    expect(await store.completeCommand(command.outbox, command.token, [fakeExit(command, "other detail")])).toEqual({ ok: false, reason: "stale_claim" });
  } finally {
    await store.dispose();
  }
});

it("R13-06 fake unkeyed: different raw secrets with one redacted shape are stale_claim", async () => {
  const store = await openFake();
  try {
    const command = await claim(store, "r13-secret");
    expect(await store.completeCommand(command.outbox, command.token, [fakeExit(command, `failed with ${SECRET}`)])).toEqual({ ok: true });
    const again = await store.completeCommand(command.outbox, command.token, [fakeExit(command, `failed with ${OTHER}`)]);
    expect(again.replayed).not.toBe(true);
    expect(again).toEqual({ ok: false, reason: "stale_claim" });
    const visible = JSON.stringify(await store.readEvents(command.goalId, 0, 20));
    expect(visible).not.toContain(SECRET);
    expect(visible).not.toContain(OTHER);
    const stored = JSON.stringify(await store.getCommand(command.outbox));
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(OTHER);
  } finally {
    await store.dispose();
  }
});

it("R13-06 fake unkeyed: a retried fail of a different secret is stale_claim", async () => {
  const store = await openFake();
  try {
    const command = await claim(store, "r13-fail");
    const failure: Failure = { retry_in_ms: 5000, error: `retry with ${SECRET}` };
    expect(await store.failCommand(command.outbox, command.token, failure)).toEqual({ ok: true, state: "pending" });
    const again = await store.failCommand(command.outbox, command.token, { retry_in_ms: 5000, error: `retry with ${OTHER}` });
    expect(again.replayed).not.toBe(true);
    expect(again).toEqual({ ok: false, reason: "stale_claim" });
  } finally {
    await store.dispose();
  }
});

it("R13-06 fake keyed: identical raw secrets replay and different raw secrets are stale", async () => {
  const store = await openFake({ replayHmacKey: KEY });
  try {
    const command = await claim(store, "r13-keyed");
    const draft = fakeExit(command, `failed with ${SECRET}`);
    expect(await store.completeCommand(command.outbox, command.token, [draft])).toEqual({ ok: true });
    expect(await store.completeCommand(command.outbox, command.token, [draft])).toEqual({ ok: true, replayed: true });
    expect(await store.completeCommand(command.outbox, command.token, [fakeExit(command, `failed with ${OTHER}`)])).toEqual({ ok: false, reason: "stale_claim" });
    expect(JSON.stringify(await store.readEvents(command.goalId, 0, 20))).not.toContain(SECRET);
  } finally {
    await store.dispose();
  }
});
