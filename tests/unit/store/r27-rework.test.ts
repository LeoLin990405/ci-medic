// R27: publish/GC own zero staging links (R27-01), lock init/recovery serialize
// on a persistent bootstrap mutex (R27-03), and the public artifact ports bound
// the queue wait and the half-open ref lookup by the entry deadline (R27-05).
import { spawn } from "node:child_process";
import { chmodSync, existsSync, fstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r27-rework-body");
const GOAL = "g_01JD00000000000000000000C2";

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  inspectGenerationAsync(sha: string): { dev: number; ino: number; fd?: number; close(): void } | null | Promise<{ dev: number; ino: number; fd?: number; close(): void } | null>;
  removeGenerationAsync(sha: string, candidate: { dev: number; ino: number; close(): void } | null): Promise<void>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => Disk>(
    "src/infra/store/postgres/disk.ts", "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a");
}

function stageEntries(prefixDir: string): string[] {
  return readdirSync(prefixDir).filter((name) => name.startsWith(".stg-") || name.startsWith(".br-"));
}

it("R27-01 a successful publish leaves zero staging/bridge entries and GC reclaims the inode", async () => {
  const dir = dataDir("r27-01-reclaim");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const prefixDir = join(dir, "blobs", staged.sha256.slice(0, 2));
  expect(stageEntries(prefixDir), "publish left a staging link or bridge behind").toEqual([]);
  expect(readdirSync(prefixDir)).toEqual([staged.sha256]);
  const handle = await disk.inspectGenerationAsync(staged.sha256);
  expect(handle).not.toBeNull();
  // Before GC the canonical leaf must be the ONLY link (nlink 1): a leftover
  // staging hard link would keep nlink at 2 and pin the blocks (R27-01).
  if (handle?.fd !== undefined) {
    expect((fstatSync(handle.fd) as { nlink?: number }).nlink).toBe(1);
  }
  await disk.removeGenerationAsync(staged.sha256, handle);
  expect(readdirSync(prefixDir), "GC did not reclaim the canonical leaf").toEqual([]);
  handle?.close();
}, 30_000);

it("R27-03 crash before identity COMMIT recovers under a persistent bootstrap mutex", async () => {
  const dir = dataDir("r27-03-boot");
  const blobs = join(dir, "blobs");
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  chmodSync(blobs, 0o700);
  const hook = join(dir, "hook.mjs");
  const worker = join(dir, "worker.mjs");
  const diskUrl = pathToFileURL(repoPath("src/infra/store/postgres/disk.ts")).href;
  writeFileSync(hook, [
    'import { registerHooks } from "node:module";',
    "registerHooks({ resolve(s, c, n) {",
    '  if ((s.startsWith("./") || s.startsWith("../")) && s.endsWith(".js")) return n(s.slice(0, -3) + ".ts", c);',
    "  return n(s, c);",
    "} });",
    "",
  ].join("\n"));
  writeFileSync(worker, [
    `const { DiskArtifacts } = await import(${JSON.stringify(diskUrl)});`,
    "const disk = new DiskArtifacts(process.argv[2], process.argv[3]);",
    "try {",
    "  const staged = await disk.stageAsync(Buffer.from(process.argv[4]));",
    "  await disk.publishAsync(staged.sha256);",
    "  process.send({ ok: true }, () => process.exit(0));",
    "} catch (error) {",
    '  process.send({ ok: false, name: error instanceof Error ? error.name : "Error" }, () => process.exit(1));',
    "}",
    "",
  ].join("\n"));
  const run = (hostId: string, env: Record<string, string>): Promise<{ ok: boolean }> => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--import", hook, worker, dir, hostId, `body-${hostId}`], {
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { ...process.env, ...env },
    });
    return new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ ok: false }); }, 8_000);
      child.on("message", (m: { ok?: boolean }) => { clearTimeout(timer); resolve({ ok: m.ok === true }); });
      child.on("exit", () => { clearTimeout(timer); resolve({ ok: false }); });
    });
  };
  const crashed = await run("crash", { C2_LOCK_CRASH_AFTER: "precommit", NODE_ENV: "test" });
  expect(crashed.ok, "precommit crash unexpectedly succeeded").toBe(false);
  // The bootstrap mutex is persistent: recovery must never unlink it (R27-03).
  expect(existsSync(join(blobs, ".blob-fs.boot"))).toBe(true);
  const first = run("a", {});
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = run("b", {});
  const outcomes = await Promise.all([first, second]);
  expect(outcomes.filter((o) => o.ok).length, "recovery left zero winners").toBeGreaterThanOrEqual(1);
  expect(existsSync(join(blobs, ".blob-fs.boot")), "recovery deleted the bootstrap mutex").toBe(true);
  expect(existsSync(join(blobs, ".blob-fs.lock"))).toBe(true);
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
}, 40_000);

type Rows = Record<string, unknown>[];

class RefLedger {
  ended = 0;
  hangRef = false;
  hangQuota = false;
  readonly sql: string[] = [];
  on(): void { return undefined; }
  async end(): Promise<void> { this.ended += 1; }
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (this.hangQuota && String(params[0] ?? "") === "blobs:quota") return new Promise<{ rows: Rows }>(() => {});
    if (sql.includes("SELECT 1 FROM artifact_refs WHERE goal_id")) {
      if (this.hangRef) return new Promise<{ rows: Rows }>(() => {});
      return { rows: [{ ok: 1 }] };
    }
    if (sql.includes("COALESCE(SUM(byte_size)")) return { rows: [{ n: 0 }] };
    if (sql.includes("INSERT INTO blob_leases")) return { rows: [] };
    if (sql.includes("INSERT INTO blob_tenant_uploads")) return { rows: [] };
    if (sql.includes("SELECT byte_size FROM blob_leases")) return { rows: [{ byte_size: 10 }] };
    if (sql.includes("SELECT sha256 FROM blob_leases")) return { rows: [{ sha256: String(params[0] ?? "") }] };
    if (sql.includes("SELECT reclaimed FROM blob_leases")) return { rows: [{ reclaimed: false }] };
    if (sql.includes("SELECT 1 FROM blob_tenant_uploads u")) return { rows: [{ ok: 1 }] };
    if (sql.includes("SELECT id FROM goals")) return { rows: [{ id: GOAL }] };
    return { rows: [] };
  }
}

interface BlobStore {
  getArtifact(goalId: string, sha: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string }>;
}

async function bind(db: RefLedger, dir: string): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: RefLedger, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  return store;
}

it("R27-05 getArtifact bounds a half-open ref lookup by the entry deadline and evicts the session", async () => {
  const dir = dataDir("r27-05-halfopen");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const db = new RefLedger();
  db.hangRef = true;
  const store = await bind(db, dir);
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = typeof ms === "number" && ms >= 9_000 ? 60 : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  try {
    const started = Date.now();
    let thrown: unknown;
    try {
      await store.getArtifact(GOAL, staged.sha256);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(Date.now() - started, "half-open ref lookup outran the entry deadline").toBeLessThan(5_000);
    // Eviction completes asynchronously after the bounded wait rejects.
    await new Promise((resolve) => realSetTimeout(resolve, 100));
    expect(db.ended, "half-open session was not evicted").toBeGreaterThanOrEqual(1);
  } finally {
    spy.mockRestore();
  }
}, 20_000);

it("R27-05 a blocked queue head cannot extend a queued getArtifact past its entry deadline", async () => {
  const dir = dataDir("r27-05-queue");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const db = new RefLedger();
  db.hangQuota = true;
  const store = await bind(db, dir);
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = typeof ms === "number" && ms >= 9_000 ? 80 : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  try {
    // The head publish hangs forever on the quota lock; the second call queues
    // behind it and must still return within its OWN entry deadline (R27-05).
    const head = store.putArtifact(GOAL, "ci_log", BODY).then(() => "ok", (e: unknown) => e);
    void head;
    await new Promise((resolve) => realSetTimeout(resolve, 20));
    const started = Date.now();
    let thrown: unknown;
    try {
      await store.getArtifact(GOAL, staged.sha256);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(Date.now() - started, "queued call waited past its own entry deadline").toBeLessThan(5_000);
  } finally {
    spy.mockRestore();
  }
}, 20_000);
