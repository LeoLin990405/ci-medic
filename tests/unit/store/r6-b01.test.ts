// A transaction stays on one session. A dropped connection fails that transaction
// and must not replay its SQL on a replacement. The general pool grows past two.
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000C2";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "t".repeat(16);
const HASH = "ab".repeat(32);

interface Applied {
  version: number;
  sha256: string;
}

interface Failure {
  name: string;
  commit_unknown?: boolean;
}

class Session {
  readonly sql: string[] = [];
  private reads = 0;

  constructor(private readonly fail: "spawn" | "result" | "commit" | "snapshot" | "none") {}

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (this.fail === "spawn" && sql.includes("SET spawn_intent_at")) throw reset();
    if (this.fail === "result" && sql.includes("last_outcome = 'complete'")) throw reset();
    if (this.fail === "commit" && sql === "COMMIT") throw reset();
    if (this.fail === "snapshot" && sql.includes("goal_seq >")) {
      this.reads += 1;
      if (this.reads >= 2) throw reset();
      return { rows: page() };
    }
    return { rows: rowsFor(sql) };
  }

  async end(): Promise<void> {
    return undefined;
  }
}

interface CommandStore {
  beginSpawn(outboxId: string, token: string): Promise<{ ok: boolean }>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  readSnapshot(goalId: string): Promise<{ events: readonly unknown[] } | null>;
}

function reset(): Error {
  return Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, state: "classify", last_hash: HASH, last_seq: 1,
    kill_requested: false, spent: { worker_runs: 0 }, budget: { max_worker_runs: 4 },
  };
}

function commandRow(): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: TOKEN, idem_key: `start_worker:${TASK}`,
    payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: true,
  };
}

function page(): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let seq = 1; seq <= 500; seq += 1) rows.push({ goal_seq: seq, type: "note", payload: {}, v: 1 });
  return rows;
}

function rowsFor(sql: string): Record<string, unknown>[] {
  if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
  if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
  if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
  if (sql.includes("SELECT last_seq, last_hash FROM goals")) return [{ last_seq: 1000, last_hash: HASH }];
  if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) return [commandRow()];
  if (sql.includes("kind = $3")) return [commandRow()];
  // A live claim update now reports the row it changed. Zero rows means the lease died.
  if (sql.includes("SET state = 'done'")) return [{ id: OUTBOX }];
  return [];
}

function saw(client: Session, needle: string): boolean {
  return client.sql.some((sql) => sql.includes(needle));
}

function taken(error: unknown): Failure {
  if (typeof error !== "object" || error === null) return { name: "" };
  const name = "name" in error && typeof error.name === "string" ? error.name : "";
  if ("commit_unknown" in error && error.commit_unknown === true) return { name, commit_unknown: true };
  return { name };
}

async function bind(store: CommandStore, primary: Session, replacement: Session): Promise<void> {
  const bindPostgres = await importOrFail<
    (
      store: CommandStore,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: undefined,
      host: { openPrimary: () => Session },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, primary, {
    tenant_id: "default", data_dir: tmp("r6-pin"), host_id: "host-a",
  }, undefined, undefined, undefined, {
    openPrimary: () => replacement,
  });
}

function exitDraft(): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `${OUTBOX}:worker.exited`,
    payload: {
      task_id: TASK, outbox_id: OUTBOX, exit_code: null, signal: null,
      reason: "crashed", duration_ms: 0, detail: "",
    },
  };
}

it("R6-01 a disconnect after the spawn token check does not write the intent on a replacement", async () => {
  const primary = new Session("spawn");
  const replacement = new Session("none");
  const store = {} as CommandStore;
  await bind(store, primary, replacement);
  let caught: Failure = { name: "" };
  try {
    await store.beginSpawn(OUTBOX, TOKEN);
  } catch (error) {
    caught = taken(error);
  }
  expect(saw(primary, "SET spawn_intent_at")).toBe(true);
  expect(caught).toEqual({ name: "StoreUnavailable" });
  expect(saw(replacement, "SET spawn_intent_at")).toBe(false);
  expect(saw(replacement, "COMMIT")).toBe(false);
});

it("R6-01 a disconnect after the result event does not split the commit", async () => {
  const primary = new Session("result");
  const replacement = new Session("none");
  const store = {} as CommandStore;
  await bind(store, primary, replacement);
  let caught: Failure = { name: "" };
  try {
    await store.completeCommand(OUTBOX, TOKEN, [exitDraft()]);
  } catch (error) {
    caught = taken(error);
  }
  expect(saw(primary, "INSERT INTO events")).toBe(true);
  expect(saw(primary, "last_outcome = 'complete'")).toBe(true);
  expect(caught).toEqual({ name: "StoreUnavailable" });
  expect(saw(replacement, "INSERT INTO events")).toBe(false);
  expect(saw(replacement, "last_outcome = 'complete'")).toBe(false);
  expect(saw(replacement, "COMMIT")).toBe(false);
});

it("R6-01 a disconnect during COMMIT reports commit_unknown and does not retry", async () => {
  const primary = new Session("commit");
  const replacement = new Session("none");
  const store = {} as CommandStore;
  await bind(store, primary, replacement);
  let caught: Failure = { name: "" };
  try {
    await store.completeCommand(OUTBOX, TOKEN, [exitDraft()]);
  } catch (error) {
    caught = taken(error);
  }
  expect(saw(primary, "INSERT INTO events")).toBe(true);
  expect(saw(primary, "COMMIT")).toBe(true);
  expect(caught).toEqual({ name: "StoreUnavailable", commit_unknown: true });
  expect(saw(replacement, "COMMIT")).toBe(false);
  expect(saw(replacement, "INSERT INTO events")).toBe(false);
});

it("R6-01 a disconnect between snapshot pages fails the snapshot", async () => {
  const primary = new Session("snapshot");
  const replacement = new Session("none");
  const store = {} as CommandStore;
  await bind(store, primary, replacement);
  let caught: Failure = { name: "" };
  try {
    await store.readSnapshot(GOAL);
  } catch (error) {
    caught = taken(error);
  }
  expect(primary.sql.filter((sql) => sql.includes("goal_seq >")).length).toBeGreaterThan(0);
  expect(caught).toEqual({ name: "StoreUnavailable" });
  expect(saw(replacement, "FROM events")).toBe(false);
  expect(saw(replacement, "COMMIT")).toBe(false);
});

const pgState = vi.hoisted(() => {
  const state: {
    created: number;
    inFlight: number;
    peak: number;
    holdAll: boolean;
    holders: Array<() => void>;
    files: Array<{ version: number; sha256: string }>;
  } = {
    created: 0,
    inFlight: 0,
    peak: 0,
    holdAll: false,
    holders: [],
    files: [],
  };
  class Client {
    readonly sql: string[] = [];

    constructor() {
      state.created += 1;
    }

    on(): void {
      return undefined;
    }

    async connect(): Promise<void> {
      return undefined;
    }

    async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
      this.sql.push(sql);
      state.inFlight += 1;
      if (state.inFlight > state.peak) state.peak = state.inFlight;
      try {
        if (state.holdAll) {
          await new Promise<void>((resolve) => {
            state.holders.push(resolve);
          });
        }
        if (sql.includes("schema_migrations")) return { rows: state.files };
        if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
        return { rows: [] };
      } finally {
        state.inFlight -= 1;
      }
    }

    async end(): Promise<void> {
      return undefined;
    }
  }
  return { state, Client };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Client },
}));

function resetPg(): void {
  const state = pgState.state;
  state.created = 0;
  state.inFlight = 0;
  state.peak = 0;
  state.holdAll = false;
  const pending = state.holders.splice(0);
  for (const release of pending) release();
}

function releaseHeld(): void {
  pgState.state.holdAll = false;
  const pending = pgState.state.holders.splice(0);
  for (const release of pending) release();
}

async function loadFiles(): Promise<void> {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Applied[]
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  pgState.state.files = listMigrationFiles("migrations");
}

async function waitPeak(atLeast: number): Promise<void> {
  const start = Date.now();
  while (pgState.state.peak < atLeast && Date.now() - start < 500) {
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

it("R6-01 more than two writers and readers expand the general pool", async () => {
  resetPg();
  await loadFiles();
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: Record<string, unknown> }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  const store = {} as {
    appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown>;
    readEvents(goalId: string, after: number, limit: number): Promise<unknown>;
  };
  await startPostgres(store, {
    kind: "postgres",
    config: {
      tenant_id: "default",
      data_dir: tmp("r6-pool"),
      host_id: "host-a",
      database_url: "postgres://app@127.0.0.1:1/cimedic",
      application_name: "cimedic-host",
    },
  });
  const opened = pgState.state.created;
  pgState.state.holdAll = true;
  const pending = [
    store.appendCommandEvents(OUTBOX, TOKEN, []),
    store.appendCommandEvents(OUTBOX, TOKEN, []),
    store.appendCommandEvents(OUTBOX, TOKEN, []),
    store.appendCommandEvents(OUTBOX, TOKEN, []),
    store.readEvents(GOAL, 0, 10),
    store.readEvents(GOAL, 0, 10),
  ];
  for (const job of pending) void job.catch(() => undefined);
  try {
    await waitPeak(3);
    expect(pgState.state.peak).toBeGreaterThan(2);
    expect(pgState.state.created).toBeGreaterThan(opened);
  } finally {
    releaseHeld();
    await Promise.all(pending.map((job) => job.catch(() => undefined)));
    await disposePostgres(store);
  }
});
