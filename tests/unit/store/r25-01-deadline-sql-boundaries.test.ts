// R25-01: deadline must be checked before BEGIN/COMMIT are emitted. A COMMIT
// already sent with an uncertain outcome must surface commit_unknown, never a
// plain StoreUnavailable that then ROLLBACKs. A spent deadline before BEGIN
// must not leave the session in a transaction.
import { chmodSync, mkdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r25-01-body");

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
}

class RecordingDb {
  readonly sql: string[] = [];
  destroyed = 0;
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  private readonly listeners = new Map<string, () => void>();
  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }
  end(): Promise<void> {
    this.listeners.get("end")?.();
    return Promise.resolve();
  }
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    return { rows: [] };
  }
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openStore(dir: string, db: RecordingDb, hooks?: {
  beforeFinalInstall?: () => void | Promise<void>;
  beforeCreateChildOpen?: () => void;
}): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: RecordingDb, config: unknown, hooks?: {
      beforeFinalInstall?: () => void | Promise<void>;
      beforeCreateChildOpen?: () => void;
    }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

function withClock(): { advance(ms: number): void; restore(): void } {
  const origin = Date.now();
  let offset = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => origin + offset);
  return {
    advance(ms: number): void { offset += ms; },
    restore(): void { spy.mockRestore(); },
  };
}

it("R25-01 a spent deadline before BEGIN does not emit BEGIN or leave a dirty session", async () => {
  const dir = dataDir("r25-01-begin");
  const db = new RecordingDb();
  const clock = withClock();
  let commits = 0;
  const originalQuery = db.query.bind(db);
  db.query = async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => {
    const rows = await originalQuery(sql);
    // putBlob opens a second transaction for the publish. Expire the shared
    // deadline only after the reclaim transaction has committed so the next
    // beginBounded sees a spent deadline before it should emit BEGIN.
    if (sql.trim().toUpperCase() === "COMMIT") {
      commits += 1;
      if (commits === 1) clock.advance(20_000);
    }
    return rows;
  };
  try {
    const store = await openStore(dir, db);
    let thrown: unknown;
    try {
      await store.putBlob(BODY);
    } catch (error) {
      thrown = error;
    }
    const begins = db.sql.filter((sql) => sql.trim().toUpperCase() === "BEGIN");
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect((thrown as { commit_unknown?: boolean } | undefined)?.commit_unknown, "pre-BEGIN failure must not be commit_unknown").toBeUndefined();
    expect(begins.length, "BEGIN was emitted after the deadline was already spent").toBe(1);
    expect(commits).toBe(1);
  } finally {
    clock.restore();
  }
}, 20_000);

it("R25-01 BEGIN emitted under a racing deadline is rolled back or the session is destroyed", async () => {
  const dir = dataDir("r25-01-begin-race");
  const db = new RecordingDb();
  const clock = withClock();
  let beginCount = 0;
  const originalQuery = db.query.bind(db);
  db.query = async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => {
    if (sql.trim().toUpperCase() === "BEGIN") {
      beginCount += 1;
      if (beginCount === 1) clock.advance(20_000);
    }
    return originalQuery(sql);
  };
  try {
    const store = await openStore(dir, db);
    let thrown: unknown;
    try {
      await store.putBlob(BODY);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(beginCount).toBeGreaterThanOrEqual(1);
    const afterFirstBegin = db.sql.slice(db.sql.findIndex((sql) => sql.trim().toUpperCase() === "BEGIN"));
    const rolled = afterFirstBegin.some((sql) => sql.trim().toUpperCase() === "ROLLBACK");
    expect(rolled || db.destroyed > 0, "BEGIN without a confirmed end left the session reusable").toBe(true);
  } finally {
    clock.restore();
  }
}, 20_000);

it("R25-01 a spent deadline before COMMIT does not emit COMMIT; an in-flight COMMIT is commit_unknown", async () => {
  const dir = dataDir("r25-01-commit");
  const db = new RecordingDb();
  const clock = withClock();
  try {
    const store = await openStore(dir, db, {
      beforeFinalInstall() {
        clock.advance(20_000);
      },
    });
    let thrown: unknown;
    try {
      await store.putBlob(BODY);
    } catch (error) {
      thrown = error;
    }
    // Deadline was spent before commitOrUnknown: COMMIT must not be emitted,
    // and the failure is a plain StoreUnavailable (not commit_unknown).
    const commits = db.sql.filter((sql) => sql.trim().toUpperCase() === "COMMIT");
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect((thrown as { commit_unknown?: boolean } | undefined)?.commit_unknown).toBeUndefined();
    expect(commits.length, "COMMIT was emitted after the deadline was already spent").toBe(1);
    expect(db.sql.some((sql) => sql.trim().toUpperCase() === "ROLLBACK") || db.destroyed > 0).toBe(true);
  } finally {
    clock.restore();
  }
}, 20_000);

it("R25-01 a hung COMMIT after emit reports commit_unknown and does not ROLLBACK", async () => {
  const dir = dataDir("r25-01-commit-unknown");
  const db = new RecordingDb();
  let stallCommit = false;
  let failCommit: (error: Error) => void = () => undefined;
  const hung = new Promise<Record<string, unknown>[]>((_resolve, reject) => {
    failCommit = reject;
  });
  void hung.catch(() => undefined);
  const original = db.query.bind(db);
  db.query = async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => {
    if (sql.trim().toUpperCase() === "COMMIT" && stallCommit) {
      db.sql.push(sql);
      return { rows: hung };
    }
    return original(sql);
  };
  const store = await openStore(dir, db, {
    beforeFinalInstall() {
      stallCommit = true;
    },
  });
  const pending = store.putBlob(BODY);
  const deadline = Date.now() + 5_000;
  while (!stallCommit || !db.sql.some((sql) => sql.trim().toUpperCase() === "COMMIT" && stallCommit)) {
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  // Force the in-flight COMMIT path to surface through the unknown handler.
  failCommit(Object.assign(new Error("connection terminated"), { code: "ECONNRESET" }));
  let thrown: unknown;
  try {
    await pending;
  } catch (error) {
    thrown = error;
  }
  const commitAt = db.sql.findIndex((sql) => sql.trim().toUpperCase() === "COMMIT");
  expect(commitAt, "COMMIT was never emitted").toBeGreaterThanOrEqual(0);
  expect(thrown).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
  const afterCommit = db.sql.slice(commitAt + 1);
  expect(afterCommit.some((sql) => sql.trim().toUpperCase() === "ROLLBACK"), "ROLLBACK after an uncertain COMMIT").toBe(false);
}, 20_000);

it("R26-04 a real-timer hung COMMIT after emit reports commit_unknown and does not ROLLBACK", async () => {
  const dir = dataDir("r26-04-commit-timer");
  const db = new RecordingDb();
  let stallCommit = false;
  let hungCommitCount = 0;
  const hung = new Promise<Record<string, unknown>[]>(() => {
    // Never settles: the commit confirmation budget must win with commit_unknown.
  });
  void hung.catch(() => undefined);
  const original = db.query.bind(db);
  db.query = async (sql: string): Promise<{ rows: Record<string, unknown>[] }> => {
    if (sql.trim().toUpperCase() === "COMMIT" && stallCommit) {
      db.sql.push(sql);
      hungCommitCount += 1;
      // The commit confirmation timer is armed immediately after this returns.
      compress = true;
      return { rows: hung };
    }
    return original(sql);
  };
  const realSetTimeout = globalThis.setTimeout;
  let compress = false;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    // Compress only the confirmation budget armed for the hung publish COMMIT.
    const delay = compress && typeof ms === "number" && ms >= 100 ? 40 : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  try {
    const store = await openStore(dir, db, {
      beforeFinalInstall() {
        stallCommit = true;
      },
    });
    const pending = store.putBlob(BODY);
    let thrown: unknown;
    try {
      await pending;
    } catch (error) {
      thrown = error;
    }
    expect(hungCommitCount, "publish COMMIT was never emitted").toBeGreaterThanOrEqual(1);
    expect(thrown).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
    const hungAt = db.sql.findIndex((sql, index) => sql.trim().toUpperCase() === "COMMIT" && index > 0);
    expect(hungAt, "hung publish COMMIT missing").toBeGreaterThanOrEqual(0);
    const afterCommit = db.sql.slice(hungAt + 1);
    expect(afterCommit.some((sql) => sql.trim().toUpperCase() === "ROLLBACK"), "ROLLBACK after an uncertain COMMIT").toBe(false);
  } finally {
    spy.mockRestore();
  }
}, 20_000);
