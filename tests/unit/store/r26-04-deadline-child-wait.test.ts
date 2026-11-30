// R26-04: putArtifact readback cannot emit a late COMMIT; hung COMMIT with a
// real timer surfaces commit_unknown; a timeout after anchoredInstall has
// spawned its child must observe that exact child running and must not release
// or re-acquire the blob lock until that real pid has exited. Single-root and
// two-root interleaved timeouts both assert the actual pid ordering (R28-03).
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r26-04-body");
const OTHER = new TextEncoder().encode("r26-04-other");

type Rows = Record<string, unknown>[];

class SharedLedger {
  readonly leases = new Map<string, { reclaimed: boolean; expired: boolean; byte_size: number }>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, number>();
  readonly refs: Array<{ goal: string; sha: string; kind: string; tenant: string }> = [];
  readonly goals = new Set<string>([GOAL]);

  answer(sql: string, p: readonly unknown[]): Rows {
    const sha = String(p[0] ?? "");
    if (sql.includes("INSERT INTO blob_leases")) {
      this.leases.set(String(p[1]), { reclaimed: false, expired: false, byte_size: Number(p[2]) });
      return [];
    }
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.add(String(p[1]));
      return [];
    }
    if (sql.includes("SELECT byte_size FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined || row.reclaimed ? [] : [{ byte_size: row.byte_size }];
    }
    if (sql.includes("SELECT sha256 FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined || row.reclaimed || row.expired ? [] : [{ sha256: sha }];
    }
    if (sql.includes("SELECT 1 FROM blob_tenant_uploads u") || sql.includes("SELECT 1 FROM artifact_refs")) {
      return [{ ok: 1 }];
    }
    if (sql.includes("FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false")) {
      return this.uploads.has(sha) ? [{ tenant_id: "default" }] : [];
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined ? [] : [{ reclaimed: row.reclaimed }];
    }
    if (sql.includes("SELECT byte_size FROM artifacts")) {
      const size = this.artifacts.get(sha);
      return size === undefined ? [] : [{ byte_size: size }];
    }
    if (sql.includes("INSERT INTO artifacts")) {
      if (!this.artifacts.has(String(p[1]))) this.artifacts.set(String(p[1]), Number(p[2]));
      return [];
    }
    if (sql.includes("SELECT 1 FROM artifact_refs WHERE goal_id = $1 AND sha256 = $2 AND kind = $3")) {
      const hit = this.refs.some((ref) => ref.goal === String(p[0]) && ref.sha === String(p[1]) && ref.kind === String(p[2]) && ref.tenant === String(p[3]));
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("INSERT INTO artifact_refs")) {
      this.refs.push({ goal: String(p[1]), sha: String(p[2]), kind: String(p[3]), tenant: String(p[0]) });
      return [];
    }
    if (sql.includes("SELECT id FROM goals")) return this.goals.has(sha) ? [{ id: sha }] : [];
    if (sql.includes("COALESCE(SUM(byte_size)")) return [{ n: 0 }];
    if (sql.includes("leased_until > clock_timestamp()")) return [{ sha256: "live" }];
    return [];
  }
}

class Session {
  constructor(readonly db: SharedLedger) {}
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    return { rows: this.db.answer(sql, params) };
  }
}

interface BlobStore {
  putArtifact(goalId: string, kind: string, bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string, confirm?: () => Promise<void>, signal?: AbortSignal, deadline?: number): Promise<void>;
  inspectGenerationAsync(sha: string): Promise<{ dev: number; ino: number; close(): void } | null>;
  removeGenerationAsync(sha: string, candidate: { dev: number; ino: number; close(): void } | null): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

interface AnchoredChild {
  pid: number;
  roots: readonly string[];
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function bind(session: Session, dir: string, hooks?: Record<string, unknown>): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

async function openDisk(dir: string, hooks?: Record<string, unknown>): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: Record<string, unknown>) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

async function childFor(root: string, timeoutMs = 5_000): Promise<AnchoredChild | undefined> {
  const children = await importOrFail<() => AnchoredChild[]>("src/infra/store/postgres/anchored-io.ts", "anchoredIoChildren");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = children().find((child) => child.roots.includes(root));
    if (hit !== undefined) return hit;
    if (Date.now() >= deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code !== "ESRCH";
  }
}

async function waitGone(pid: number, timeoutMs = 10_000): Promise<number> {
  const exitAt = await importOrFail<(pid: number) => number | undefined>(
    "src/infra/store/postgres/anchored-io.ts",
    "anchoredChildExitAt",
  );
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const recorded = exitAt(pid);
    if (recorded !== undefined) return recorded;
    if (!alive(pid)) return Date.now();
    if (Date.now() >= deadline) throw new Error(`helper pid ${String(pid)} did not exit`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function probeAcquire(blobs: string): Promise<{ acquireAt: number; exitOrder: number }> {
  const acquireBlobLock = await importOrFail<
    (dir: string, dev: number, ino: number, blockMs: number, budgetMs: number) => Promise<{ ok: boolean; busy: boolean }>
  >("src/infra/store/postgres/blob-lock.ts", "acquireBlobLock");
  const releaseBlobLock = await importOrFail<
    (dir: string, commit: boolean, budgetMs: number) => Promise<void>
  >("src/infra/store/postgres/blob-lock.ts", "releaseBlobLock");
  const info = lstatSync(blobs);
  const started = Date.now();
  let contested = false;
  for (;;) {
    try {
      const taken = await acquireBlobLock(blobs, info.dev, info.ino, 0, 25_000);
      if (taken.ok) {
        // Record the acquisition at the instant the lock is held, before the
        // release round-trip can overlap the tested child's exit.
        const acquireAt = Date.now();
        if (contested) {
          await releaseBlobLock(blobs, false, 25_000);
          return { acquireAt, exitOrder: started };
        }
        await releaseBlobLock(blobs, false, 25_000);
        continue;
      }
      if (!taken.busy) throw new Error("blob lock failed instead of waiting");
      contested = true;
    } catch (error) {
      if ((error as { name?: string }).name !== "StoreUnavailable") throw error;
      contested = true;
    }
    if (Date.now() - started > 25_000) throw new Error("blob lock wait exceeded 25s");
  }
}

it("R26-04 putArtifact readback shares the caller's deadline and cannot emit a late COMMIT", async () => {
  const dir = dataDir("r26-04-readback");
  const db = new SharedLedger();
  const session = new Session(db);
  const sql: string[] = [];
  const original = session.query.bind(session);
  session.query = async (text: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> => {
    sql.push(text);
    return original(text, params);
  };
  const clockOrigin = Date.now();
  let offset = 0;
  const spy = vi.spyOn(Date, "now").mockImplementation(() => clockOrigin + offset);
  try {
    let readPinned = false;
    const store = await bind(session, dir, {
      afterReadPin() {
        readPinned = true;
        offset = 20_000;
      },
    });
    let thrown: unknown;
    try {
      await store.putArtifact(GOAL, "ci_log", BODY);
    } catch (error) {
      thrown = error;
    }
    expect(readPinned, "putArtifact readback never reached afterReadPin").toBe(true);
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    const artifactInsertAt = sql.findIndex((text) => text.includes("INSERT INTO artifacts"));
    expect(artifactInsertAt, "artifact INSERT ran after the shared deadline was spent in readback").toBe(-1);
    const commits = sql
      .map((text, index) => ({ text, index }))
      .filter((item) => item.text.trim().toUpperCase() === "COMMIT");
    expect(
      commits.some((item) => sql.slice(0, item.index).some((text) => text.includes("INSERT INTO artifact_refs") || text.includes("INSERT INTO artifacts"))),
      "late COMMIT sealed an artifact after the spent readback",
    ).toBe(false);
  } finally {
    spy.mockRestore();
  }
}, 20_000);

it("R26-04 timeout after anchoredInstall spawn waits for the real child pid before lock re-acquire", async () => {
  const dir = dataDir("r26-04-exit");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const handle = await disk.inspectGenerationAsync(staged.sha256);
  expect(handle).not.toBeNull();
  const blobs = `${dir}/blobs`;
  process.env["C2_OFFLOOP_UNLINK_STALL_MS"] = "10000";
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = typeof ms === "number" && ms >= 9_000 ? 1_500 : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  try {
    const started = Date.now();
    let thrown: unknown;
    const probe = probeAcquire(blobs);
    const pending = disk.removeGenerationAsync(staged.sha256, handle).then(() => undefined, (error: unknown) => {
      thrown = error;
    });
    const child = await childFor(blobs);
    expect(child, "unlink helper was never spawned").toBeDefined();
    const pid = child!.pid;
    expect(alive(pid), "unlink helper pid was not running before the timeout").toBe(true);
    await pending;
    // Capture the call's completion at the instant the tested operation
    // settles, before the auxiliary pid/lock probes add their own time.
    const settledAt = Date.now();
    const exitAt = await waitGone(pid);
    const probeResult = await probe;
    const elapsed = settledAt - started;
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(exitAt, "helper exit was not observed").toBeGreaterThan(0);
    expect(probeResult.acquireAt, "lock was re-acquired before the real child pid exited").toBeGreaterThanOrEqual(exitAt);
    expect(elapsed, "caller returned before the real child pid exited").toBeGreaterThanOrEqual(exitAt - started);
  } finally {
    spy.mockRestore();
    delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
  }
}, 40_000);

it("R26-04 a two-root interleaved timeout waits for its own child pid before re-acquire", async () => {
  const dirA = dataDir("r26-04-iso-a");
  const dirB = dataDir("r26-04-iso-b");
  let releaseA = (): void => {};
  let releaseB = (): void => {};
  let enteredA = false;
  let enteredB = false;
  let blockA = true;
  let blockB = true;
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeStagedCommit?: () => Promise<void> }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const slowA = new DiskArtifacts(dirA, "host-a", {
    beforeStagedCommit() {
      if (!blockA) return Promise.resolve();
      enteredA = true;
      return new Promise<void>((resolve) => { releaseA = resolve; });
    },
  });
  const slowB = new DiskArtifacts(dirB, "host-b", {
    beforeStagedCommit() {
      if (!blockB) return Promise.resolve();
      enteredB = true;
      return new Promise<void>((resolve) => { releaseB = resolve; });
    },
  });
  const blobsA = `${dirA}/blobs`;
  const blobsB = `${dirB}/blobs`;
  const stagedA = await slowA.stageAsync(BODY);
  const stagedB = await slowB.stageAsync(OTHER);
  const probeA = probeAcquire(blobsA);
  const timedA = slowA.publishAsync(stagedA.sha256, undefined, undefined, Date.now() + 1_500);
  const liveB = slowB.publishAsync(stagedB.sha256);
  const deadline = Date.now() + 10_000;
  while (!enteredA || !enteredB) {
    if (Date.now() >= deadline) throw new Error("publishes did not pause with a live helper");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  try {
    const childA = await childFor(blobsA);
    const childB = await childFor(blobsB);
    expect(childA, "root A helper was never spawned").toBeDefined();
    expect(childB, "root B helper was never spawned").toBeDefined();
    expect(alive(childA!.pid), "root A helper was not running before its timeout").toBe(true);
    expect(alive(childB!.pid), "root B helper was not running before A's timeout").toBe(true);
    const timedOutA = await timedA.then(() => "ok", (error: unknown) => error);
    expect((timedOutA as { name?: string }).name).toBe("StoreUnavailable");
    const exitA = await waitGone(childA!.pid);
    expect(alive(childB!.pid), "root B helper was killed by root A's timeout").toBe(true);
    const acquiredA = await probeA;
    expect(acquiredA.acquireAt, "root A lock re-acquired before root A's child exited").toBeGreaterThanOrEqual(exitA);
    // Root B was never timed out: releasing its commit barrier lets it publish.
    blockB = false;
    releaseB();
    await liveB;
    expect(await slowB.readAsync(stagedB.sha256)).toEqual(OTHER);
    // Root A remains usable after the timed-out helper was reaped.
    blockA = false;
    releaseA();
    const againA = await slowA.stageAsync(new TextEncoder().encode("r26-04-again-a"));
    await slowA.publishAsync(againA.sha256);
    expect(await slowA.readAsync(againA.sha256)).not.toBeNull();
  } finally {
    releaseA();
    releaseB();
    await Promise.allSettled([timedA, liveB, probeA]);
  }
}, 40_000);
