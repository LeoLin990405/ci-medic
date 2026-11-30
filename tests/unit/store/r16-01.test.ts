// R16-01: putArtifact's inode rotation must wait on the blob lock without
// freezing the stop lane, and an abort after publish must roll the ref back.
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";
const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000B1";

function sha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const control = vi.hoisted(() => {
  const box = {
    mode: "idle",
    waiting: false,
    opened: false,
    abort: (): void => undefined,
    entered: Promise.resolve(),
    mark: (): void => undefined,
    gate: Promise.resolve(),
    release: (): void => undefined,
    slowMarked: false,
    slowStarted: Promise.resolve(),
    slowMark: (): void => undefined,
    slowGate: Promise.resolve(),
    slowRelease: (): void => undefined,
    /** Every fs entry point the mock saw, in call order. */
    trace: [] as string[],
    /** Answers the reclaim ledger queries for one expired sha. */
    reclaiming: false,
    sha: "",
    bytes: 0,
    reset(mode: string): void {
      box.mode = mode;
      box.waiting = false;
      box.opened = false;
      box.abort = () => undefined;
      box.entered = new Promise((resolve) => { box.mark = resolve; });
      box.gate = new Promise((resolve) => { box.release = resolve; });
      box.slowMarked = false;
      box.slowStarted = new Promise((resolve) => { box.slowMark = resolve; });
      box.slowGate = new Promise((resolve) => { box.slowRelease = resolve; });
      box.trace = [];
      box.reclaiming = false;
      box.sha = "";
      box.bytes = 0;
    },
  };
  box.reset("idle");
  return box;
});

const pgState = vi.hoisted(() => {
  const clients: Probe[] = [];
  const migrations: Array<{ version: number; sha256: string }> = [];
  let lastClaimToken = "";
  class Probe {
    readonly sql: string[] = [];
    readonly listeners = new Map<string, Array<() => void>>();
    ended = 0;
    constructor() { clients.push(this); }
    async connect(): Promise<void> {}
    on(event: string, listener: () => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }
    emit(event: string): void {
      for (const listener of this.listeners.get(event) ?? []) listener();
    }
    async query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
      const p = params ?? [];
      this.sql.push(sql);
      if (sql.includes("schema_migrations")) return { rows: migrations };
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
      if (sql.includes("SELECT reclaimed FROM blob_leases") && !control.opened) {
        control.opened = true;
        if (control.mode === "abort") control.abort();
        if (control.mode === "stop") {
          control.waiting = true;
          control.mark();
          await control.gate;
        }
        return { rows: [] };
      }
      if (control.reclaiming) {
        if (sql.includes("SELECT reclaimed FROM blob_leases")) return { rows: [{ reclaimed: true }] };
        if (sql.startsWith("SELECT sha256, byte_size FROM blob_leases")) {
          return { rows: [{ sha256: control.sha, byte_size: control.bytes }] };
        }
        if (sql.startsWith("UPDATE blob_leases")) return { rows: [{ sha256: control.sha }] };
        if (sql.includes("UPDATE blob_tenant_uploads")) return { rows: [] };
        if (sql.includes("FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false")) return { rows: [] };
      }
      if (control.waiting && sql.includes("SKIP LOCKED") && sql.includes("FROM outbox")) {
        control.waiting = false;
        control.release();
      }
      if (sql.includes("SKIP LOCKED") && sql.includes("FROM outbox")) {
        return {
          rows: [{
            id: OUTBOX,
            goal_id: GOAL,
            kind: "stop_worker",
            task_id: "t_01JD00000000000000000000T1",
            attempts: 0,
            slot_held: false,
            payload: { task_id: "t_01JD00000000000000000000T1", reason: "stop", grace_ms: 5000 },
            idem_key: "stop_worker:t_01JD00000000000000000000T1",
            rearm_count: 0,
            spawn_intent_at: null,
            spawn_host: null,
            kill_requested: false,
          }],
        };
      }
      if (sql.includes("UPDATE outbox") && sql.includes("claim_token = $1")) {
        lastClaimToken = String(p[0] ?? "");
        return { rows: [{ id: OUTBOX }] };
      }
      if (sql.includes("claim_token, attempts, slot_held")) {
        return {
          rows: [{
            id: OUTBOX, goal_id: GOAL, kind: "stop_worker", task_id: "t_01JD00000000000000000000T1",
            attempts: 1, slot_held: false, state: "running", claim_token: lastClaimToken || String(p[1] ?? ""),
            holder: "host-a", claim_expires_at: Date.now() + 60_000, fresh: true, last_outcome: null,
            last_params_sha256: null, payload: {}, idem_key: "k", rearm_count: 0, spawn_intent_at: null, spawn_host: null,
          }],
        };
      }
      if (sql.includes("UPDATE outbox") && sql.includes("state = 'done'")) return { rows: [{ id: OUTBOX }] };
      if (sql.includes("FOR UPDATE") && sql.includes("outbox") && sql.includes("claim_token = $2")) {
        return { rows: [{ id: OUTBOX, state: "running", fresh: true, claim_token: String(p[1] ?? "") }] };
      }
      if (sql.includes("SELECT id FROM goals")) return { rows: [{ id: GOAL }] };
      if (sql.includes("COALESCE(SUM(byte_size)")) return { rows: [{ n: 0 }] };
      if (sql.includes("INSERT INTO blob_leases")) return { rows: [] };
      if (sql.includes("INSERT INTO blob_tenant_uploads")) return { rows: [] };
      if (sql.includes("SELECT sha256 FROM blob_leases")) return { rows: [{ sha256: String(p[0] ?? "") }] };
      if (sql.includes("SELECT 1 FROM blob_tenant_uploads u")) return { rows: [{ ok: 1 }] };
      if (sql.includes("SELECT byte_size FROM blob_leases")) return { rows: [{ byte_size: 8 }] };
      if (sql.includes("SELECT byte_size FROM artifacts") || sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [] };
      if (sql.includes("AS goal_state")) {
        return {
          rows: [{
            claim_token: lastClaimToken, state: "running", goal_id: GOAL,
            task_id: "t_01JD00000000000000000000T1", fresh: true, kill_requested: false, goal_state: "classify",
          }],
        };
      }
      if (sql.includes("kind = 'stop_worker'") && sql.includes("LIMIT 1")) return { rows: [{ ok: 1 }] };
      return { rows: [] };
    }
    async end(): Promise<void> { this.ended += 1; }
  }
  return { clients, migrations, Probe };
});

vi.mock("pg", () => ({ default: { Client: pgState.Probe } }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const readImpl = actual["read"] as (...args: unknown[]) => void;
  const writeImpl = actual["write"] as (...args: unknown[]) => void;
  const fsyncImpl = actual["fsync"] as (...args: unknown[]) => void;
  const readSyncImpl = actual["readSync"] as (...args: unknown[]) => number;
  const writeSyncImpl = actual["writeSync"] as (...args: unknown[]) => number;
  const fsyncSyncImpl = actual["fsyncSync"] as (...args: unknown[]) => void;
  const seen = (name: string, run: () => unknown): unknown => {
    control.trace.push(name);
    return run();
  };
  // The async entry points are the ones the libuv threadpool serves. A slow
  // gate on them holds the upload or reclaim without holding the event loop;
  // the synchronous ones hold it, which is what R18-03 removes.
  const slow = (name: string, run: () => void): void => {
    if (control.mode === "trace") {
      seen(name, run);
      return;
    }
    if (control.mode !== "slow") {
      run();
      return;
    }
    seen(name, run);
    if (!control.slowMarked) {
      control.slowMarked = true;
      control.slowMark();
    }
    void control.slowGate.then(run, run);
  };
  return {
    ...actual,
    read: (...args: unknown[]) => slow("read", () => readImpl(...args)),
    write: (...args: unknown[]) => slow("write", () => writeImpl(...args)),
    fsync: (...args: unknown[]) => slow("fsync", () => fsyncImpl(...args)),
    readSync: (...args: unknown[]) => seen("readSync", () => readSyncImpl(...args)),
    writeSync: (...args: unknown[]) => seen("writeSync", () => writeSyncImpl(...args)),
    fsyncSync: (...args: unknown[]) => seen("fsyncSync", () => fsyncSyncImpl(...args)),  };
});

interface Claimed { outbox_id: string; claim_token: string }
interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  reclaimBlobs(): Promise<void>;
  putArtifact(
    goalId: string,
    kind: string,
    bytes: Uint8Array,
    opts?: { signal?: AbortSignal },
  ): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
  assertCommandLive(
    outboxId: string,
    token: string,
  ): Promise<{ live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean }>;
}

function lockHeld(lockPath: string): boolean {
  const probe = new DatabaseSync(lockPath);
  probe.exec("PRAGMA busy_timeout = 0");
  try {
    probe.exec("BEGIN IMMEDIATE");
    probe.exec("ROLLBACK");
    return false;
  } catch {
    return true;
  } finally {
    probe.close();
  }
}

const HOLD_SCRIPT = `
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
const [lockPath, heldMarker, ms] = process.argv.slice(1);
const db = new DatabaseSync(lockPath);
db.exec("PRAGMA busy_timeout = 10000");
db.exec("BEGIN IMMEDIATE");
writeFileSync(heldMarker, "1");
const end = Date.now() + Number(ms);
while (Date.now() < end) {}
db.exec("COMMIT");
db.close();
`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function launch(script: string, args: string[]): ChildProcess {
  return spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, ...args], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function exitOf(child: ChildProcess, ms: number): Promise<{ code: number | null; stderr: string }> {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child timed out: ${stderr}`));
    }, ms);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

function artifactWrites(): number {
  return pgState.clients.reduce((count, client) => count + client.sql.filter((sql) =>
    sql.includes("INSERT INTO artifacts") || sql.includes("INSERT INTO artifact_refs")).length, 0);
}

async function openStore(dataRoot: string): Promise<Store> {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Array<{ version: number; sha256: string }>
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const EventStoreFactory = await importOrFail<
    { create(kind: string, config: unknown, options?: unknown): Store }
  >("src/infra/store/index.ts", "EventStoreFactory");
  pgState.migrations.splice(0, pgState.migrations.length, ...listMigrationFiles(repoPath("migrations")));
  pgState.clients.splice(0, pgState.clients.length);
  mkdirSync(join(dataRoot, "blobs"), { recursive: true, mode: 0o700 });
  chmodSync(join(dataRoot, "blobs"), 0o700);
  const store = EventStoreFactory.create("postgres", {
    database_url: "postgres://store@127.0.0.1:1/cimedic",
    tenant_id: "default",
    data_dir: dataRoot,
    host_id: "host-a",
  }, { migrationsDir: repoPath("migrations") });
  await store.start();
  return store;
}

const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };
const BODY = new TextEncoder().encode("r16-01-body");

it("R16-01 stop claim and empty complete stay under 100ms while putArtifact rotates under an external blob lock", async () => {
  control.reset("stop");
  const dataRoot = tmp("r16-01-stop");
  const store = await openStore(dataRoot);
  let child: ChildProcess | undefined;
  let held: Promise<{ code: number | null; stderr: string }> | undefined;
  const pending = store.putArtifact(GOAL, "ci_log", BODY);
  const watched = pending.then(() => "resolved" as const, (error: unknown) => error);
  try {
    await Promise.race([
      control.entered,
      sleep(2000).then(() => { throw new Error("putArtifact never reached the reference lease check"); }),
    ]);
    const lockPath = join(dataRoot, "blobs", ".blob-fs.lock");
    const heldMarker = join(dataRoot, "held");
    child = launch(HOLD_SCRIPT, [lockPath, heldMarker, "2000"]);
    held = exitOf(child, 20_000);
    for (let i = 0; i < 600 && !existsSync(heldMarker); i += 1) await sleep(5);
    expect(existsSync(heldMarker)).toBe(true);
    expect(lockHeld(lockPath)).toBe(true);
    const claimStart = performance.now();
    const claimed = await Promise.race([
      store.claimCommands(STOP_QUERY),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(claimed).not.toBe("slow");
    expect(performance.now() - claimStart).toBeLessThan(100);
    if (typeof claimed === "string") throw new Error("claim missing");
    const livenessStart = performance.now();
    const live = await Promise.race([
      store.assertCommandLive(claimed[0]!.outbox_id, claimed[0]!.claim_token),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(live).not.toBe("slow");
    expect(performance.now() - livenessStart).toBeLessThan(100);
    expect(live).toMatchObject({ live: true });
    const completeStart = performance.now();
    const done = await Promise.race([
      store.completeCommand(claimed[0]!.outbox_id, claimed[0]!.claim_token, []),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(done).not.toBe("slow");
    expect(performance.now() - completeStart).toBeLessThan(100);
    expect(done).toMatchObject({ ok: true });
    const still = await Promise.race([watched, sleep(0).then(() => "pending" as const)]);
    expect(still).toBe("pending");
  } finally {
    control.release();
    child?.kill("SIGKILL");
    await held?.catch(() => undefined);
    await watched.catch(() => undefined);
    await store.dispose();
  }
}, 15_000);

it("R16-01 abort after putBlob publish and before the ref commit rolls back with zero artifact rows", async () => {
  control.reset("abort");
  const dataRoot = tmp("r16-01-abort");
  const store = await openStore(dataRoot);
  const controller = new AbortController();
  control.abort = () => { controller.abort(); };
  const pending = store.putArtifact(GOAL, "ci_log", BODY, { signal: controller.signal });
  try {
    await expect(pending).rejects.toMatchObject({ name: "Aborted" });
    expect(artifactWrites()).toBe(0);
  } finally {
    await pending.catch(() => undefined);
    await store.dispose();
  }
});

it("R17-02 stop claim, liveness, and empty complete stay under 100ms while putArtifact rotates under slow file I/O", async () => {
  control.reset("slow");
  const dataRoot = tmp("r17-02-slow");
  const store = await openStore(dataRoot);
  const pending = store.putArtifact(GOAL, "ci_log", BODY);
  const watched = pending.then(() => "resolved" as const, (error: unknown) => error);
  try {
    await Promise.race([
      control.slowStarted,
      sleep(2000).then(() => { throw new Error("putArtifact never reached slow file I/O"); }),
    ]);
    const claimStart = performance.now();
    const claimed = await Promise.race([
      store.claimCommands(STOP_QUERY),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(claimed).not.toBe("slow");
    expect(performance.now() - claimStart).toBeLessThan(100);
    if (typeof claimed === "string") throw new Error("claim missing");
    const livenessStart = performance.now();
    const live = await Promise.race([
      store.assertCommandLive(claimed[0]!.outbox_id, claimed[0]!.claim_token),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(live).not.toBe("slow");
    expect(performance.now() - livenessStart).toBeLessThan(100);
    expect(live).toMatchObject({ live: true });
    const completeStart = performance.now();
    const done = await Promise.race([
      store.completeCommand(claimed[0]!.outbox_id, claimed[0]!.claim_token, []),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(done).not.toBe("slow");
    expect(performance.now() - completeStart).toBeLessThan(100);
    expect(done).toMatchObject({ ok: true });
    expect(await Promise.race([watched, sleep(0).then(() => "pending" as const)])).toBe("pending");
  } finally {
    control.slowRelease();
    await watched.catch(() => undefined);
    await store.dispose();
  }
}, 15_000);

it("R18-03 putArtifact stages, publishes, reads back, and rotates through async file I/O only", async () => {
  control.reset("trace");
  const dataRoot = tmp("r18-03-trace");
  const store = await openStore(dataRoot);
  // The prefix directory already exists, so nothing on this path creates one.
  const prefix = sha256Of(BODY).slice(0, 2);
  mkdirSync(join(dataRoot, "blobs", prefix), { recursive: true, mode: 0o700 });
  chmodSync(join(dataRoot, "blobs", prefix), 0o700);
  control.trace = [];
  await store.putArtifact(GOAL, "ci_log", BODY);
  const seen = [...control.trace];
  // Publish and rotation fsync the directory. The readback and the rotation
  // read the bytes. Staging writes them in the anchored child, off this loop.
  expect(seen).toContain("read");
  expect(seen).toContain("fsync");
  // No bulk data operation and no directory fsync stayed on the event loop.
  expect(seen.filter((name) => name === "writeSync" || name === "readSync" || name === "fsyncSync")).toEqual([]);
  await store.dispose();
}, 15_000);

it("R18-03 stop claim, liveness, and empty complete stay under 100ms while reclaim unlinks under slow file I/O", async () => {
  control.reset("idle");
  const dataRoot = tmp("r18-03-reclaim");
  const store = await openStore(dataRoot);
  const written = await store.putBlob(new TextEncoder().encode("r18-03-reclaim-body"));
  control.reset("slow");
  control.reclaiming = true;
  control.sha = written.sha256;
  control.bytes = written.bytes;
  const pending = store.reclaimBlobs();
  const watched = pending.then(() => "resolved" as const, (error: unknown) => error);
  try {
    await Promise.race([
      control.slowStarted,
      sleep(2000).then(() => { throw new Error("reclaim never reached slow file I/O"); }),
    ]);
    const claimStart = performance.now();
    const claimed = await Promise.race([
      store.claimCommands(STOP_QUERY),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(claimed).not.toBe("slow");
    expect(performance.now() - claimStart).toBeLessThan(100);
    if (typeof claimed === "string") throw new Error("claim missing");
    const livenessStart = performance.now();
    const live = await Promise.race([
      store.assertCommandLive(claimed[0]!.outbox_id, claimed[0]!.claim_token),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(live).not.toBe("slow");
    expect(performance.now() - livenessStart).toBeLessThan(100);
    expect(live).toMatchObject({ live: true });
    const completeStart = performance.now();
    const done = await Promise.race([
      store.completeCommand(claimed[0]!.outbox_id, claimed[0]!.claim_token, []),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(done).not.toBe("slow");
    expect(performance.now() - completeStart).toBeLessThan(100);
    expect(done).toMatchObject({ ok: true });
    expect(await Promise.race([watched, sleep(0).then(() => "pending" as const)])).toBe("pending");
    control.slowRelease();
    expect(await watched).toBe("resolved");
    // The generation was unlinked and the ledger revoked it, on disk.
    expect(control.trace).toContain("fsync");
    expect(control.trace.filter((name) => name === "fsyncSync")).toEqual([]);
    expect(existsSync(join(dataRoot, "blobs", written.sha256.slice(0, 2), written.sha256))).toBe(false);
  } finally {
    control.slowRelease();
    control.reclaiming = false;
    await watched.catch(() => undefined);
    await store.dispose();
  }
}, 15_000);
