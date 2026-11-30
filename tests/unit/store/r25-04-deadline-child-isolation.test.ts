// R25-04: one end-to-end deadline covers post-commit readback; a timed-out
// request must not kill a helper still serving another live request; the blob
// lock stays held until the mutating child has actually exited.
import { chmodSync, mkdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r25-04-body");
const OTHER = new TextEncoder().encode("r25-04-other");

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
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string, confirm?: () => Promise<void>, signal?: AbortSignal, deadline?: number): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
  inspectGenerationAsync(sha: string): Promise<{ dev: number; ino: number; close(): void } | null>;
  removeGenerationAsync(sha: string, candidate: { dev: number; ino: number; close(): void } | null): Promise<void>;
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

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a");
}

it("R25-04 a timed-out install does not kill a concurrent live helper", async () => {
  const dirA = dataDir("r25-04-iso-a");
  const dirB = dataDir("r25-04-iso-b");
  let releaseA = (): void => {};
  let releaseB = (): void => {};
  let enteredA = false;
  let enteredB = false;
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeFinalInstall?: () => Promise<void> }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const slowA = new DiskArtifacts(dirA, "host-a", {
    beforeFinalInstall() {
      enteredA = true;
      return new Promise<void>((resolve) => { releaseA = resolve; });
    },
  });
  const slowB = new DiskArtifacts(dirB, "host-b", {
    beforeFinalInstall() {
      enteredB = true;
      return new Promise<void>((resolve) => { releaseB = resolve; });
    },
  });
  const stagedA = await slowA.stageAsync(BODY);
  const stagedB = await slowB.stageAsync(OTHER);
  const live = slowB.publishAsync(stagedB.sha256);
  // Under default-concurrency load the two publishes can take hundreds of ms
  // to reach beforeFinalInstall. Keep A's deadline long enough to enter the
  // pause; the assertion below still requires A to time out while B stays live.
  const timed = slowA.publishAsync(stagedA.sha256, undefined, undefined, Date.now() + 2_000);
  const deadline = Date.now() + 10_000;
  while (!enteredA || !enteredB) {
    if (Date.now() >= deadline) throw new Error("publishes did not pause");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  try {
    const timedOut = await timed.then(() => "ok", (error: unknown) => error);
    expect((timedOut as { name?: string }).name).toBe("StoreUnavailable");
    expect(enteredB, "live helper was lost before the timed-out request settled").toBe(true);
    releaseB();
    await live;
    expect(await slowB.readAsync(stagedB.sha256)).toEqual(OTHER);
  } finally {
    releaseA();
    releaseB();
    await Promise.allSettled([timed, live]);
  }
}, 40_000);

it("R25-04 lock re-acquire waits for the timed-out child exit with no early grace", async () => {
  const dir = dataDir("r25-04-exit");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const handle = await disk.inspectGenerationAsync(staged.sha256);
  expect(handle).not.toBeNull();
  const blobs = `${dir}/blobs`;
  process.env["C2_OFFLOOP_UNLINK_STALL_MS"] = "10000";
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = typeof ms === "number" && ms >= 9_000 ? 80 : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  try {
    const started = Date.now();
    let thrown: unknown;
    let acquireAt = -1;
    let childExitAt = -1;
    const anchoredChildStopped = await importOrFail<() => Promise<void>>(
      "src/infra/store/postgres/anchored-io.ts",
      "anchoredChildStopped",
    );
    const exitWatch = anchoredChildStopped().then(() => {
      childExitAt = Date.now() - started;
    });
    const acquireBlobLock = await importOrFail<
      (dir: string, dev: number, ino: number, blockMs: number, budgetMs: number) => Promise<{ ok: boolean; busy: boolean }>
    >("src/infra/store/postgres/blob-lock.ts", "acquireBlobLock");
    const releaseBlobLock = await importOrFail<
      (dir: string, commit: boolean, budgetMs: number) => Promise<void>
    >("src/infra/store/postgres/blob-lock.ts", "releaseBlobLock");
    const info = (await import("node:fs")).lstatSync(blobs);
    const probe = (async () => {
      const began = Date.now();
      let contested = false;
      for (;;) {
        try {
          const taken = await acquireBlobLock(blobs, info.dev, info.ino, 0, 25_000);
          if (taken.ok) {
            await releaseBlobLock(blobs, false, 25_000);
            if (contested) {
              acquireAt = Date.now() - began;
              return;
            }
            continue;
          }
          if (!taken.busy) throw new Error("blob lock failed instead of waiting");
          contested = true;
        } catch (error) {
          if ((error as { name?: string }).name !== "StoreUnavailable") throw error;
          contested = true;
        }
        if (Date.now() - began > 25_000) throw new Error("blob lock wait exceeded 25s");
      }
    })();
    try {
      await disk.removeGenerationAsync(staged.sha256, handle);
    } catch (error) {
      thrown = error;
    }
    const elapsed = Date.now() - started;
    await probe;
    await Promise.race([exitWatch, new Promise<void>((resolve) => { setTimeout(resolve, 2_000); })]);
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(acquireAt, "lock re-acquired before the caller returned").toBeGreaterThanOrEqual(elapsed - 25);
    expect(childExitAt, "child exit was not observed before unlock").toBeGreaterThanOrEqual(0);
    expect(acquireAt, "lock released before the child exited").toBeGreaterThanOrEqual(childExitAt - 25);
  } finally {
    spy.mockRestore();
    delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
  }
}, 40_000);
