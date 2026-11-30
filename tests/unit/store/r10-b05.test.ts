// R10-05 (readapted by R11-06 and R12-05): outbox.last_params_sha256 decides
// whether a repeated completeCommand or failCommand is the same call. Since
// R12-05 the default digest is a domain-separated SHA-256 over the C1
// REDACTED params plus redaction metadata — zero raw secret bytes enter the
// unkeyed hash — while a real secret (was_redacted: true) still never
// collides with a literal "[REDACTED]" input (was_redacted: false).
// R13-06: that redacted unkeyed digest is tagged and is not a replay proof,
// so a retry that carries a secret is stale_claim even when the raw bytes match.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { exitedDraft, newTask, receivedDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { jcs, sha256hex } from "../../helpers/jcs.js";
import { useTmpDirs } from "../../helpers/repo.js";

const LAST_PARAMS_DOMAIN = "c2:last_params_sha256:redacted:v3";
const UNKEYED_REDACTED_PREFIX = "unkeyed-redacted-unverifiable:";
const redactedDigest = (params: unknown, redactionCount: number): string => {
  const body = sha256hex(jcs({
    domain: LAST_PARAMS_DOMAIN, params, was_redacted: redactionCount > 0, redaction_count: redactionCount,
  }));
  return redactionCount > 0 ? `${UNKEYED_REDACTED_PREFIX}${body}` : body;
};

const tmp = useTmpDirs();
const SECRET = "s3cret-r10-params";
const REDACTED = "[REDACTED:known_secret]";
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const NOW = "2026-11-28T00:00:00.000Z";
const HASH = "ab".repeat(32);

type Failure = { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } };
type DigestOf = (text: string) => string;

const sha: DigestOf = (text) => createHash("sha256").update(text).digest("hex");

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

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

/** One start_worker command on a live claim. It records what the two mark statements write. */
class CommandDb {
  readonly calls: Call[] = [];
  state: "running" | "pending" | "done" = "running";
  last_outcome: string | null = null;
  last_params_sha256: string | null = null;
  last_error: string | null = null;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql.includes("SELECT goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return { rows: [this.commandRow()] };
    if (sql.includes("last_outcome = 'fail'") && sql.includes("claim_token = NULL")) {
      this.state = "pending";
      this.last_outcome = "fail";
      this.last_error = text(params[2]);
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

  eventPayloads(): Record<string, unknown>[] {
    return this.calls
      .filter((call) => call.sql.includes("INSERT INTO events"))
      .map((call) => call.params[10] as Record<string, unknown>);
  }

  private commandRow(): Record<string, unknown> {
    const running = this.state === "running";
    return {
      id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: this.state,
      claim_token: this.state === "pending" ? null : TOKEN,
      attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
      last_error: this.last_error, error_code: null, last_outcome: this.last_outcome,
      last_params_sha256: this.last_params_sha256,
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

async function openPg(db: CommandDb): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: CommandDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r10-b05"), host_id: "host-a", known_secrets: [SECRET] });
  return store;
}

it("R10-05 postgres: failCommand persists the redacted-metadata digest and redacts last_error", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const failure: Failure = { retry_in_ms: 5000, error: `retry with ${SECRET}` };
  expect(await store.failCommand(OUTBOX, TOKEN, failure)).toEqual({ ok: true, state: "pending" });
  const redacted: Failure = { retry_in_ms: 5000, error: `retry with ${REDACTED}` };
  expect({ last_error: db.last_error, digest: db.last_params_sha256 }).toEqual({
    last_error: redacted.error,
    digest: redactedDigest(redacted, 1),
  });
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  // Unkeyed redacted retries are unverifiable. A literal "[REDACTED]" input is still a different call.
  expect(await store.failCommand(OUTBOX, TOKEN, failure)).toEqual({ ok: false, reason: "stale_claim" });
  expect(await store.failCommand(OUTBOX, TOKEN, redacted)).toEqual({ ok: false, reason: "stale_claim" });
  const marks = db.calls.filter((call) => call.sql.includes("last_outcome = 'fail'") && call.sql.includes("claim_token = NULL"));
  expect(marks).toHaveLength(1);
});

it("R10-05 postgres: completeCommand persists the redacted-metadata digest and redacted events", async () => {
  const db = new CommandDb();
  const store = await openPg(db);
  const draft = exitDraft(`failed with ${SECRET}`);
  expect(await store.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: true });
  const redacted = exitDraft(`failed with ${REDACTED}`);
  const redactedCanonical = [{
    type: draft.type, v: draft.v, actor: draft.actor, task_id: draft.task_id,
    causation_id: draft.causation_id, idem_key: draft.idem_key, payload: redacted.payload,
  }];
  expect({ persisted: db.eventPayloads(), digest: db.last_params_sha256 }).toEqual({
    persisted: [redacted.payload],
    digest: redactedDigest(redactedCanonical, 1),
  });
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  expect(await store.completeCommand(OUTBOX, TOKEN, [draft])).toEqual({ ok: false, reason: "stale_claim" });
  expect(await store.completeCommand(OUTBOX, TOKEN, [redacted])).toEqual({ ok: false, reason: "stale_claim" });
  expect(db.calls.filter((call) => call.sql.includes("SET state = 'done'"))).toHaveLength(1);
});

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
}

interface Claimed {
  goalId: string;
  task: string;
  outbox: string;
  token: string;
}

async function openFake(): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => Date.parse(NOW) },
    knownSecrets: [SECRET],
  });
  await store.start();
  return store;
}

/** A claimed start_worker command on a fresh Goal. */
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

function exitOf(command: Claimed, detail: string): Record<string, unknown> {
  return exitedDraft({ task: command.task, outbox: command.outbox, cause: CAUSE }, "exited", { detail });
}

it("R10-05 fake: last_params_sha256 replays the identical raw call, never a literal [REDACTED] input", async () => {
  const store = await openFake();
  try {
    const first = await claim(store, "r10-complete");
    const draft = exitOf(first, `failed with ${SECRET}`);
    expect(await store.completeCommand(first.outbox, first.token, [draft])).toEqual({ ok: true });
    expect(JSON.stringify(await store.readEvents(first.goalId, 0, 20))).not.toContain(SECRET);
    expect(await store.completeCommand(first.outbox, first.token, [draft])).toEqual({ ok: false, reason: "stale_claim" });
    // R11-06/R12-05: the redaction metadata separates a real secret
    // (was_redacted: true) from a literal "[REDACTED]" input, so the latter
    // is a different call, not a replay of the secret-bearing one.
    expect(await store.completeCommand(first.outbox, first.token, [exitOf(first, `failed with ${REDACTED}`)]))
      .toEqual({ ok: false, reason: "stale_claim" });
    // A different text is a different call.
    expect(await store.completeCommand(first.outbox, first.token, [exitOf(first, "failed with something else")]))
      .toEqual({ ok: false, reason: "stale_claim" });
    expect((await store.readEvents(first.goalId, 0, 20)).filter((event) => event["type"] === "worker.exited")).toHaveLength(1);

    const second = await claim(store, "r10-retry");
    const failure: Failure = { retry_in_ms: 10, error: `retry with ${SECRET}` };
    expect(await store.failCommand(second.outbox, second.token, failure)).toEqual({ ok: true, state: "pending" });
    expect(await store.failCommand(second.outbox, second.token, failure)).toEqual({ ok: false, reason: "stale_claim" });
    expect(await store.failCommand(second.outbox, second.token, { retry_in_ms: 10, error: `retry with ${REDACTED}` }))
      .toEqual({ ok: false, reason: "stale_claim" });
    expect(await store.failCommand(second.outbox, second.token, { retry_in_ms: 10, error: "retry with something else" }))
      .toEqual({ ok: false, reason: "stale_claim" });

    const third = await claim(store, "r10-dead");
    const dead: Failure = { dead: { error_code: "executor_failed", error: `worker said ${SECRET}` } };
    expect(await store.failCommand(third.outbox, third.token, dead)).toEqual({ ok: true, state: "dead" });
    expect(JSON.stringify(await store.readEvents(third.goalId, 0, 20))).not.toContain(SECRET);
    expect(await store.failCommand(third.outbox, third.token, dead)).toEqual({ ok: false, reason: "stale_claim" });
    expect(await store.failCommand(third.outbox, third.token, { dead: { error_code: "executor_failed", error: `worker said ${REDACTED}` } }))
      .toEqual({ ok: false, reason: "stale_claim" });
  } finally {
    await store.dispose();
  }
});
