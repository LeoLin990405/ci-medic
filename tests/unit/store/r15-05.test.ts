// R15-05: tenant-bound listTasks, InvalidEvent on missing dead.error_code, stored-row chain replay.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { receivedDraft, draft, newTask } from "../../helpers/c2/builders.js";
import { jcs, sha256hex } from "../../helpers/jcs.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const BASE = 1_700_000_000_000;
const ENGINE_TS = fileURLToPath(new URL("../../../src/infra/store/postgres/engine.ts", import.meta.url));

function independent(envelope: Record<string, unknown>): { payload_sha256: string; hash: string } {
  const header: Record<string, unknown> = {};
  for (const key of Object.keys(envelope)) {
    if (key === "hash" || key === "payload") continue;
    header[key] = envelope[key];
  }
  const prev = typeof envelope["prev_hash"] === "string" ? envelope["prev_hash"] : "";
  return {
    payload_sha256: sha256hex(jcs(envelope["payload"])),
    hash: sha256hex(prev + jcs(header)),
  };
}

class PgSession {
  readonly sql: Array<{ text: string; params: readonly unknown[] }> = [];
  async connect(): Promise<void> {}
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push({ text: sql, params });
    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 3 }] };
    if (sql.includes("FROM outbox WHERE id") && sql.includes("FOR UPDATE")) {
      return {
        rows: [{
          id: OUTBOX, goal_id: GOAL, kind: "start_worker", task_id: TASK,
          state: "running", claim_token: "tok", attempts: 1, slot_held: true, spawn_intent_at: null,
          spawn_host: null, last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
          last_claim_token: null, idem_key: `start:${TASK}`, payload: {}, fingerprint: null, rearm_count: 0,
          fresh: true,
        }],
      };
    }
    if (sql.includes("goal_id FROM outbox")) return { rows: [{ goal_id: GOAL }] };
    if (sql.includes("INSERT INTO goal_leases")) return { rows: [{ epoch: 1 }] };
    if (sql.includes("FROM goal_leases")) return { rows: [{ holder: "holder", epoch: 1, live: true }] };
    if (sql.includes("FROM goals")) return { rows: [{ id: GOAL, tenant_id: "default", state: "running", kill_requested: false }] };
    return { rows: [] };
  }
  async end(): Promise<void> {}
}

interface FailStore {
  failCommand(outboxId: string, token: string, failure: { dead?: { error_code?: unknown; error: string } }): Promise<unknown>;
}

interface ListStore {
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<T>,
  ): Promise<T>;
}

async function openPgFail(): Promise<FailStore> {
  const bindPostgres = await importOrFail<(
    store: FailStore,
    client: PgSession,
    config: unknown,
    hooks: undefined,
    listen: undefined,
  ) => void>("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as FailStore;
  bindPostgres(store, new PgSession(), {
    tenant_id: "default",
    data_dir: tmp("r15-05-pg"),
    host_id: "host-a",
    known_secrets: [],
  }, undefined, undefined);
  return store;
}

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: { id: string } }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number }>;
  withGoalTx<T>(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: GoalTx) => Promise<T>,
  ): Promise<T>;
  enqueueCommand?(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; claim_token: string }>>;
  failCommand(outboxId: string, token: string, failure: { dead?: { error_code?: unknown; error: string } }): Promise<unknown>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
}

interface GoalTx {
  listTasks(): Promise<readonly Record<string, unknown>[]>;
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

async function openFake(): Promise<FakeStore> {
  const { EventStoreFactory } = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = (EventStoreFactory as { create(kind: string, config: unknown): FakeStore }).create("fake", {
    clock: { now: () => BASE },
    host_id: "h1",
    tenant_id: "default",
    known_secrets: [],
    data_dir: tmp("r15-05-fake"),
  });
  await store.start();
  return store;
}

async function leasedGoal(store: FakeStore): Promise<{ goalId: string; lease: { holder: string; epoch: number } }> {
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: "r15-05" }) }, { max_active: 4 });
  const epoch = (await store.acquireLease(created.goal.id, "holder", 60_000)).epoch;
  return { goalId: created.goal.id, lease: { holder: "holder", epoch } };
}

it("R15-05 postgres listTasks scopes query by tenant_id", () => {
  const source = readFileSync(ENGINE_TS, "utf8");
  const snippet = source.match(/listTasks\(\): Promise[\s\S]*?;\n/)?.[0] ?? "";
  expect(snippet).toMatch(/tenant_id\s*=\s*\$2/);
  expect(snippet).toMatch(/this\.work\.tenant/);
});

it("R15-05 postgres listTasks binds the transaction tenant", async () => {
  const bindPostgres = await importOrFail<(
    store: ListStore,
    client: PgSession,
    config: unknown,
    hooks: undefined,
    listen: undefined,
  ) => void>("src/infra/store/postgres/engine.ts", "bindPostgres");
  const session = new PgSession();
  const store = {} as ListStore;
  bindPostgres(store, session, {
    tenant_id: "tenant-alpha",
    data_dir: tmp("r15-05-list"),
    host_id: "host-a",
    known_secrets: [],
  }, undefined, undefined);
  const acquired = await store.acquireLease(GOAL, "holder", 60_000);
  if (acquired === null) throw new Error("lease missing");
  const lease = { holder: "holder", epoch: acquired.epoch };
  await store.withGoalTx(GOAL, lease, (tx) => tx.listTasks());
  const listed = session.sql.filter((call) => call.text.includes("FROM tasks") && call.text.includes("tenant_id = $2"));
  expect(listed).toHaveLength(1);
  expect(listed[0]?.text).toContain("WHERE goal_id = $1 AND tenant_id = $2");
  expect(listed[0]?.params).toEqual([GOAL, "tenant-alpha"]);
});

it("R15-05 fake failCommand rejects missing dead.error_code with InvalidEvent", async () => {
  const { InvalidEvent } = await importAllOrFail("src/infra/store/index.ts", ["InvalidEvent"]);
  const store = await openFake();
  const { goalId, lease } = await leasedGoal(store);
  const outbox = await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.upsertTaskProjection({
      id: TASK, goal_id: goalId, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "work", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null,
    });
    return tx.enqueueCommand({
      kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}`,
      payload: {
        task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
        base: { kind: "fixture", commit: "a".repeat(40) }, objective: "work", scope_globs: ["src/**"],
        acceptance: { command_id: "test", argv_sha256: "ab".repeat(32) }, evidence: [], mock_output: null,
      },
    });
  });
  const [claimed] = await store.claimCommands({ holder: "holder", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  await expect(store.failCommand(claimed.outbox_id, claimed.claim_token, { dead: { error: "no code" } })).rejects.toBeInstanceOf(InvalidEvent);
  void outbox;
});

it("R15-05 postgres failCommand rejects missing dead.error_code with InvalidEvent", async () => {
  const { InvalidEvent } = await importAllOrFail("src/infra/store/index.ts", ["InvalidEvent"]);
  const store = await openPgFail();
  await expect(
    store.failCommand(OUTBOX, "tok", { dead: { error: "no code" } }),
  ).rejects.toBeInstanceOf(InvalidEvent);
});

it("R15-05 fake listTasks returns only tasks for the active goal", async () => {
  const store = await openFake();
  const { goalId, lease } = await leasedGoal(store);
  const other = newTask();
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.upsertTaskProjection({
      id: TASK, goal_id: goalId, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "mine", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null,
    });
    await tx.upsertTaskProjection({
      id: other, goal_id: goalId, role: "worker", step_id: "s2", plan_version: 1, executor: "mock",
      objective: "also-mine", scope_globs: ["src/**"], state: "pending", attempt: 1, retry_of: null,
      tenant_id: "other-tenant",
    } as Record<string, unknown>);
    const listed = await tx.listTasks();
    expect(listed.map((row) => row["id"])).toEqual([TASK]);
    expect(listed.some((row) => row["id"] === other)).toBe(false);
  });
  const otherGoal = await store.createGoal({ draft: receivedDraft({ externalRef: "other-goal" }) }, { max_active: 4 });
  const otherLease = { holder: "holder", epoch: (await store.acquireLease(otherGoal.goal.id, "holder", 60_000)).epoch };
  await store.withGoalTx(otherGoal.goal.id, otherLease, async (tx) => {
    const listed = await tx.listTasks();
    expect(listed).toHaveLength(0);
  });
});

it("R15-05 C2-CHAIN-01 stored readEvents rows recompute payload_sha256 and hash", async () => {
  const store = await openFake();
  const created = await store.createGoal({ draft: receivedDraft({ externalRef: "chain" }) }, { max_active: 4 });
  const goalId = created.goal.id;
  const lease = { holder: "holder", epoch: (await store.acquireLease(goalId, "holder", 60_000)).epoch };
  const seed = await store.readEvents(goalId, 0, 1);
  const cause = String(seed[0]?.["id"] ?? "");
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([draft("task.created", {
      task: TASK,
      cause,
      idem: `${TASK}:task.created`,
      payload: {
        task_id: TASK, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
        objective: "work", scope_globs: ["src/**"], attempt: 1, retry_of: null,
        workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
      },
    })]);
  });
  const stored = await store.readEvents(goalId, 0, 50);
  expect(stored.length).toBeGreaterThan(1);
  for (const envelope of stored) {
    expect(independent(envelope)).toEqual({
      payload_sha256: envelope["payload_sha256"],
      hash: envelope["hash"],
    });
    expect(envelope["fingerprint"]).toBeUndefined();
  }
  for (let i = 1; i < stored.length; i += 1) {
    expect(stored[i]?.["prev_hash"]).toBe(stored[i - 1]?.["hash"]);
  }
});