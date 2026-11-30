// Snapshot isolation, listen recovery, column privileges, and UTF-8 migrations.
import { constants, closeSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const HASH = "ab".repeat(32);
const PAGE = 500;
const CHAIN = 600;
const tmp = useTmpDirs();

const EVENT_COLUMNS = [
  "tenant_id", "goal_id", "goal_seq", "id", "ts", "task_id", "causation_id", "type", "v", "actor",
  "payload", "payload_sha256", "idem_key", "prev_hash", "hash", "fingerprint",
] as const;

const AUDIT_COLUMNS = ["tenant_id", "id", "role", "action", "target", "request_id", "kill_id", "ts"] as const;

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
    return { rows: custom ?? [] };
  }
}

class ListenProbe {
  readonly sql: string[] = [];
  readonly sqlAtThrow: number[] = [];
  readonly handlers = new Map<string, (...args: unknown[]) => unknown>();
  connects = 0;
  failConnects = 0;
  refuseListen = false;

  async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (this.refuseListen && sql.startsWith("LISTEN")) {
      this.refuseListen = false;
      throw new Error("listen refused");
    }
    return { rows: [] };
  }

  on(event: string, listener: (...args: unknown[]) => unknown): void {
    this.handlers.set(event, listener);
  }

  async connect(): Promise<void> {
    if (this.connects > 0) throw new Error("Client has already been connected. You cannot reuse a client.");
    this.connects += 1;
    if (this.failConnects > 0) {
      this.failConnects -= 1;
      this.sqlAtThrow.push(this.sql.length);
      throw new Error("connect down");
    }
  }
}

interface Bound {
  readSnapshot(goalId: string): Promise<{
    events: readonly Record<string, unknown>[];
    head: { last_seq: number; last_hash: string };
  } | null>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
}

function eventRow(seq: number): Record<string, unknown> {
  return {
    tenant_id: "default", goal_id: GOAL, goal_seq: seq, id: `e_${String(seq).padStart(4, "0")}`,
    ts: "2026-11-28T00:00:00.000Z", task_id: null, causation_id: null, type: "goal.received",
    v: 1, actor: "host", payload: {}, payload_sha256: HASH, idem_key: `k-${seq}`,
    prev_hash: HASH, hash: HASH,
  };
}

function pagesOf(db: MockDb): Call[] {
  return db.calls.filter((call) => call.sql.includes("LIMIT") && call.sql.includes("goal_seq"));
}

async function open(db: MockDb, listen?: ListenProbe, factory?: () => ListenProbe): Promise<Bound> {
  const bindPostgres = await importOrFail<
    (
      store: Bound,
      client: MockDb,
      config: unknown,
      hooks: undefined,
      listen?: ListenProbe,
      lane?: undefined,
      host?: { factory?: () => ListenProbe },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Bound;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("pg"), host_id: "host-a" }, undefined, listen, undefined, factory === undefined ? undefined : { factory });
  return store;
}

it("C2-CHAIN-03 readSnapshot pages inside one repeatable-read transaction", async () => {
  const db = new MockDb();
  db.handler = (sql, params) => {
    if (sql.includes("last_seq")) return [{ last_seq: CHAIN, last_hash: HASH }];
    if (sql.includes("LIMIT") && sql.includes("goal_seq >")) {
      const after = Number(params[1]);
      const limit = Number(params[2]);
      const rows: Rows = [];
      const end = Math.min(CHAIN, after + limit);
      for (let seq = after + 1; seq <= end; seq += 1) rows.push(eventRow(seq));
      return rows;
    }
    return undefined;
  };
  const store = await open(db);
  const snap = await store.readSnapshot(GOAL);
  const begin = db.calls.findIndex((call) => call.sql === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const commit = db.calls.findIndex((call) => call.sql === "COMMIT");
  const head = db.calls.findIndex((call) => call.sql.includes("last_seq"));
  const pages = pagesOf(db);
  expect(begin).toBeGreaterThanOrEqual(0);
  expect(snap?.events).toHaveLength(CHAIN);
  expect(snap?.head).toEqual({ last_seq: CHAIN, last_hash: HASH });
  expect(pages.length).toBeGreaterThanOrEqual(2);
  expect(pages[0]?.params[1]).toBe(0);
  expect(pages[0]?.params[3]).toBe("default");
  for (const page of pages) {
    expect(Number(page.params[2])).toBeLessThanOrEqual(PAGE);
    const at = db.calls.indexOf(page);
    expect(at).toBeGreaterThan(begin);
    expect(at).toBeLessThan(commit);
  }
  expect(head).toBeGreaterThan(begin);
  expect(commit).toBeGreaterThan(head);
  expect(db.calls.filter((call) => call.sql.includes("ORDER BY goal_seq") && !call.sql.includes("LIMIT"))).toEqual([]);
});

it("C2-CHAIN-04 a missing goal still commits the read-only snapshot", async () => {
  const db = new MockDb();
  const store = await open(db);
  expect(await store.readSnapshot(GOAL)).toBeNull();
  const begin = db.calls.findIndex((call) => call.sql === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const commit = db.calls.findIndex((call) => call.sql === "COMMIT");
  expect(begin).toBeGreaterThanOrEqual(0);
  expect(commit).toBeGreaterThan(begin);
  expect(db.calls.some((call) => call.sql.includes("ORDER BY goal_seq") && !call.sql.includes("LIMIT"))).toBe(false);
});

it("C2-NOTIFY-01 a failed LISTEN is tried again", async () => {
  const listen = new ListenProbe();
  listen.refuseListen = true;
  const store = await open(new MockDb(), listen);
  // R11-05: the caller sees StoreUnavailable, never the raw driver text.
  await expect(store.subscribe("goal_events", () => undefined)).rejects.toMatchObject({ name: "StoreUnavailable" });
  await store.subscribe("goal_events", () => undefined);
  expect(listen.sql.filter((sql) => sql === "LISTEN goal_events").length).toBeGreaterThanOrEqual(2);
  expect(listen.sql.filter((sql) => sql === "LISTEN commands_ready").length).toBeGreaterThanOrEqual(1);
});

it("C2-NOTIFY-01 an ended listen reconnects within a bound", async () => {
  const created: ListenProbe[] = [];
  let failures = 2;
  const factory = (): ListenProbe => {
    const probe = new ListenProbe();
    if (failures > 0) {
      probe.failConnects = 1;
      failures -= 1;
    }
    created.push(probe);
    return probe;
  };
  const listen = new ListenProbe();
  const store = await open(new MockDb(), listen, factory);
  await store.subscribe("goal_events", () => undefined);
  expect(listen.connects).toBe(0);
  expect(listen.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  const onError = listen.handlers.get("error");
  const onEnd = listen.handlers.get("end");
  expect(onError).toEqual(expect.any(Function));
  expect(onEnd).toEqual(expect.any(Function));
  await onEnd?.();
  expect(created).toHaveLength(3);
  expect(created[0]?.sql).toEqual([]);
  expect(created[1]?.sql).toEqual([]);
  expect(created[0]?.sqlAtThrow).toEqual([0]);
  expect(created[1]?.sqlAtThrow).toEqual([0]);
  expect(created[2]?.sql).toEqual(["LISTEN goal_events", "LISTEN commands_ready"]);
  expect(created[2]?.connects).toBe(1);
  await expect(created[2]?.connect()).rejects.toThrow(/already been connected/);
  expect(() => onError?.(new Error("socket"))).not.toThrow();
});

it("C2-MIG-02 column UPDATE covers every events and operator_audit column", async () => {
  const checkHostStartup = await importOrFail<
    (client: { query(sql: string): Promise<{ rows: Rows }> }, files: readonly { version: number; sha256: string }[]) => Promise<unknown>
  >("src/infra/store/startup.ts", "checkHostStartup");
  const seen: string[] = [];
  await checkHostStartup({
    async query(sql: string) {
      seen.push(sql);
      if (sql.includes("schema_migrations")) return { rows: [{ version: 1, sha256: "aa" }] };
      if (sql.includes("has_table_privilege")) return { rows: [{ can_mutate: false }] };
      return { rows: [] };
    },
  }, [{ version: 1, sha256: "aa" }]);
  const priv = seen.find((sql) => sql.includes("has_column_privilege")) ?? "";
  for (const column of EVENT_COLUMNS) {
    expect(priv).toContain(`has_column_privilege(current_user, 'events', '${column}', 'UPDATE')`);
  }
  for (const column of AUDIT_COLUMNS) {
    expect(priv).toContain(`has_column_privilege(current_user, 'operator_audit', '${column}', 'UPDATE')`);
  }
  expect(priv).toContain("has_table_privilege");
  expect(priv).toContain("'DELETE'");
  expect(priv).toContain("'TRUNCATE'");
});

it("C2-MIG-02 listMigrationFiles keeps UTF-8 text", async () => {
  const listMigrationFiles = await importOrFail<
    (dir: string) => { text: string }[]
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const dir = tmp("utf8");
  writeFileSync(join(dir, "0001_note.sql"), "café\n");
  expect(listMigrationFiles(dir)[0]?.text).toBe("café\n");
});

it("C2-MIG-02 listMigrationFiles rejects invalid UTF-8", async () => {
  const listMigrationFiles = await importOrFail<
    (dir: string) => { text: string }[]
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const dir = tmp("bad-utf8");
  const fd = openSync(join(dir, "0001_bad.sql"), constants.O_WRONLY | constants.O_CREAT);
  writeSync(fd, new Uint8Array([0xff]));
  closeSync(fd);
  expect(() => listMigrationFiles(dir)).toThrow();
});

it("C2-MIG-02 the host keeps a safe migration refusal and hides driver text", async () => {
  const main = readFileSync(repoPath("src/main.ts"), "utf8");
  expect(main).toContain("hostFailureLine");
  expect(main).toContain('fail("store unavailable")');
  expect(main).not.toContain("1500");
  expect(main).toContain("max_running_start_worker");
  const hostFailureLine = await importOrFail<(error: unknown) => string>(
    "src/infra/store/startup.ts",
    "hostFailureLine",
  );
  const MigrationRefused = await importOrFail<new (message: string) => Error>(
    "src/infra/store/migrate.ts",
    "MigrationRefused",
  );
  const kept = [
    "schema ahead: 2 > 1",
    "schema missing",
    "schema behind: 0 < 1",
    "migration 0001 checksum mismatch",
    "events table is writable by app role",
    "blobs directory permissions too wide",
    "migrations directory missing",
    "migration lock timeout",
    "migration failed",
  ];
  for (const message of kept) expect(hostFailureLine(new MigrationRefused(message))).toBe(message);
  expect(hostFailureLine(new Error("schema missing"))).toBe("store unavailable");
  expect(hostFailureLine(new Error("connect ECONNREFUSED password=secret"))).toBe("store unavailable");
  expect(hostFailureLine(new MigrationRefused("schema ahead\npassword=secret"))).toBe("store unavailable");
});
