// R15-01: async blob lock waiting must not block the stop lane; the lock file
// must open only inside a kernel-pinned blobs root (never on an absolute path
// after a directory swap).
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const OUTBOX = "o_01JD00000000000000000000B1";
const pgState = vi.hoisted(() => {
  const clients: Probe[] = [];
  const migrations: Array<{ version: number; sha256: string }> = [];
  let lastClaimToken = "";
  class Probe {
    readonly sql: string[] = [];
    readonly listeners = new Map<string, Array<() => void>>();
    ended = 0;
    constructor() { clients.push(this); }
    on(event: string, listener: () => void): void {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
    }
    emit(event: string): void {
      for (const listener of this.listeners.get(event) ?? []) listener();
    }
    async connect(): Promise<void> {}
    async query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
      const p = params ?? [];
      this.sql.push(sql);
      if (sql.includes("schema_migrations")) return { rows: migrations };
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
      if (sql.includes("SKIP LOCKED") && sql.includes("FROM outbox")) {
        return {
          rows: [{
            id: OUTBOX,
            goal_id: "g_01JD00000000000000000000C2",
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
            id: OUTBOX,
            goal_id: "g_01JD00000000000000000000C2",
            kind: "stop_worker",
            task_id: "t_01JD00000000000000000000T1",
            attempts: 1,
            slot_held: false,
            state: "running",
            claim_token: lastClaimToken || String(p[1] ?? ""),
            holder: "host-a",
            claim_expires_at: Date.now() + 60_000,
            fresh: true,
            last_outcome: null,
            last_params_sha256: null,
            payload: {},
            idem_key: "k",
            rearm_count: 0,
            spawn_intent_at: null,
            spawn_host: null,
          }],
        };
      }
      if (sql.includes("UPDATE outbox") && sql.includes("state = 'done'")) return { rows: [{ id: OUTBOX }] };
      if (sql.includes("FOR UPDATE") && sql.includes("outbox") && sql.includes("claim_token = $2")) {
        return { rows: [{ id: OUTBOX, state: "running", fresh: true, claim_token: String(p[1] ?? "") }] };
      }
      if (sql.includes("COALESCE(SUM(byte_size)")) return { rows: [{ n: 0 }] };
      if (sql.includes("INSERT INTO blob_leases")) return { rows: [] };
      if (sql.includes("INSERT INTO blob_tenant_uploads")) return { rows: [] };
      if (sql.includes("SELECT sha256 FROM blob_leases")) return { rows: [{ sha256: String(p[0] ?? "") }] };
      if (sql.includes("SELECT 1 FROM blob_tenant_uploads u")) return { rows: [{ ok: 1 }] };
      if (sql.includes("SELECT reclaimed FROM blob_leases")) return { rows: [{ reclaimed: false }] };
      if (sql.includes("SELECT byte_size FROM blob_leases")) return { rows: [{ byte_size: 10 }] };
      if (sql.includes("SELECT sha256, byte_size FROM blob_leases")) return { rows: [] };
      if (sql.includes("SELECT 1 FROM artifact_refs") || sql.includes("SELECT byte_size FROM artifacts")) return { rows: [] };
      return { rows: [] };
    }
    async end(): Promise<void> { this.ended += 1; }
  }
  return { clients, migrations, Probe };
});

vi.mock("pg", () => ({ default: { Client: pgState.Probe } }));

interface Claimed { outbox_id: string; claim_token: string }
interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  putBlob(bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
}

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  stage(bytes: Uint8Array): { sha256: string; bytes: number };
  publish(sha: string, confirm?: () => Promise<void>, signal?: AbortSignal): Promise<void>;
}

type DiskCtor = new (
  root: string,
  hostId?: string,
  hooks?: { beforeBlobMutate?: () => void; beforeBlobSyscall?: () => void },
) => Disk;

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

function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    let names: string[] = [];
    try { names = readdirSync(current); } catch { return; }
    for (const name of names) {
      const path = join(current, name);
      const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path, rel);
      else out.push(`${rel}:${String(info.size)}`);
    }
  };
  walk(dir, "");
  out.sort();
  return out;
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

it("R15-01 stop claim and empty complete stay under 100ms while putBlob contends for the blob lock", async () => {
  const dataRoot = tmp("r15-01-stop");
  const store = await openStore(dataRoot);
  const pendingBlob = { current: undefined as Promise<unknown> | undefined };
  try {
    const DiskArtifacts = await importOrFail<DiskCtor>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
    const disk = new DiskArtifacts(dataRoot, "host-a");
    await disk.put(new TextEncoder().encode("r15-01-seed"));
    const lockPath = join(dataRoot, "blobs", ".blob-fs.lock");
    const heldMarker = join(dataRoot, "held");
    const child = launch(HOLD_SCRIPT, [lockPath, heldMarker, "1500"]);
    const held = exitOf(child, 20_000);
    for (let i = 0; i < 600 && !existsSync(heldMarker); i += 1) await sleep(5);
    expect(existsSync(heldMarker)).toBe(true);
    const blob = new TextEncoder().encode("r15-01 contends during stop lane");
    pendingBlob.current = store.putBlob(blob).then(() => "ok" as const, (error: unknown) => error);
    // Wait until putBlob is visibly contending for the held lock.
    for (let i = 0; i < 400; i += 1) {
      const raced = await Promise.race([
        pendingBlob.current.then(() => "done" as const),
        sleep(0).then(() => "pending" as const),
      ]);
      if (raced === "pending" && lockHeld(lockPath)) break;
      await sleep(5);
    }
    const claimStart = performance.now();
    const claimRace = Promise.race([
      store.claimCommands(STOP_QUERY),
      sleep(2000).then(() => "slow" as const),
    ]);
    const claimed = await claimRace;
    expect(claimed).not.toBe("slow");
    expect(performance.now() - claimStart).toBeLessThan(100);
    expect(claimed).toHaveLength(1);
    const completeStart = performance.now();
    const done = await Promise.race([
      store.completeCommand(claimed[0]!.outbox_id, claimed[0]!.claim_token, []),
      sleep(2000).then(() => "slow" as const),
    ]);
    expect(done).not.toBe("slow");
    expect(performance.now() - completeStart).toBeLessThan(100);
    expect(done).toMatchObject({ ok: true });
    const outcome = await held;
    expect(outcome.code, outcome.stderr).toBe(0);
  } finally {
    await pendingBlob.current;
    await store.dispose();
  }
});

it("R15-01 pre-aborted putBlob rejects within 200ms without touching storage", async () => {
  const dataRoot = tmp("r15-01-abort-pre");
  const store = await openStore(dataRoot);
  try {
    const controller = new AbortController();
    controller.abort();
    const started = performance.now();
    await expect(store.putBlob(new TextEncoder().encode("aborted"), { signal: controller.signal }))
      .rejects.toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(200);
  } finally {
    await store.dispose();
  }
});

it("R15-01 abort during putBlob publish lock wait rejects within 200ms", async () => {
  const dataRoot = tmp("r15-01-abort-pub");
  const store = await openStore(dataRoot);
  const DiskArtifacts = await importOrFail<DiskCtor>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(dataRoot, "host-a");
  let child: ChildProcess | undefined;
  let held: Promise<{ code: number | null; stderr: string }> | undefined;
  const watched = { current: undefined as Promise<unknown> | undefined };
  try {
    await disk.put(new TextEncoder().encode("r15-01-abort-seed"));
    const lockPath = join(dataRoot, "blobs", ".blob-fs.lock");
    const heldMarker = join(dataRoot, "held");
    child = launch(HOLD_SCRIPT, [lockPath, heldMarker, "8000"]);
    held = exitOf(child, 20_000);
    for (let i = 0; i < 600 && !existsSync(heldMarker); i += 1) await sleep(5);
    expect(existsSync(heldMarker)).toBe(true);
    expect(lockHeld(lockPath)).toBe(true);
    const controller = new AbortController();
    const pending = store.putBlob(new TextEncoder().encode("aborted-bytes"), { signal: controller.signal });
    watched.current = pending.then(() => "resolved" as const, (error: unknown) => error);
    // Deterministically wait until the upload is queued behind the held lock.
    for (let i = 0; i < 400; i += 1) {
      const raced = await Promise.race([
        watched.current.then(() => "done" as const),
        sleep(0).then(() => "pending" as const),
      ]);
      if (raced === "pending" && lockHeld(lockPath)) break;
      await sleep(5);
    }
    const stillWaiting = await Promise.race([
      watched.current.then(() => "done" as const),
      sleep(0).then(() => "pending" as const),
    ]);
    expect(stillWaiting, "upload settled before entering the lock wait").toBe("pending");
    const started = performance.now();
    controller.abort();
    const outcome = await Promise.race([
      watched.current,
      sleep(250).then(() => "slow" as const),
    ]);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(200);
  } finally {
    child?.kill("SIGKILL");
    await held?.catch(() => undefined);
    await watched.current;
    await store.dispose();
  }
});

it("R15-01 abort while a second publish waits on the in-process blob tail rejects within 50ms", async () => {
  const root = tmp("r15-01-tail");
  const DiskArtifacts = await importOrFail<DiskCtor>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(root, "host-a");
  let child: ChildProcess | undefined;
  let held: Promise<{ code: number | null; stderr: string }> | undefined;
  const firstSeen = { current: undefined as Promise<unknown> | undefined };
  const secondSeen = { current: undefined as Promise<unknown> | undefined };
  try {
    await disk.put(new TextEncoder().encode("r15-01-tail-seed"));
    const lockPath = join(root, "blobs", ".blob-fs.lock");
    const heldMarker = join(root, "held-tail");
    child = launch(HOLD_SCRIPT, [lockPath, heldMarker, "8000"]);
    held = exitOf(child, 20_000);
    for (let i = 0; i < 600 && !existsSync(heldMarker); i += 1) await sleep(5);
    expect(existsSync(heldMarker)).toBe(true);
    expect(lockHeld(lockPath)).toBe(true);
    const firstStaged = disk.stage(new TextEncoder().encode("r15-01-tail-first"));
    const secondStaged = disk.stage(new TextEncoder().encode("r15-01-tail-second"));
    const first = disk.publish(firstStaged.sha256);
    firstSeen.current = first.then(() => "resolved" as const, (error: unknown) => error);
    const controller = new AbortController();
    const second = disk.publish(secondStaged.sha256, undefined, controller.signal);
    secondSeen.current = second.then(() => "resolved" as const, (error: unknown) => error);
    // Deterministically wait until the second publish is queued behind the held
    // lock instead of a fixed sleep, so the abort→reject measurement is not
    // padded by setup overhead under parallel load (R27-06).
    for (let i = 0; i < 400; i += 1) {
      const raced = await Promise.race([
        firstSeen.current.then(() => "done" as const),
        sleep(0).then(() => "pending" as const),
      ]);
      if (raced === "pending" && lockHeld(lockPath)) break;
      await sleep(2);
    }
    const stillWaiting = await Promise.race([
      firstSeen.current,
      sleep(0).then(() => "pending" as const),
    ]);
    expect(stillWaiting).toBe("pending");
    const started = performance.now();
    controller.abort();
    const outcome = await Promise.race([
      secondSeen.current,
      sleep(250).then(() => "slow" as const),
    ]);
    expect(outcome).toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(50);
    child.kill("SIGKILL");
    await held.catch(() => undefined);
    child = undefined;
    await first;
    await disk.publish(disk.stage(new TextEncoder().encode("r15-01-tail-third")).sha256);
  } finally {
    child?.kill("SIGKILL");
    await held?.catch(() => undefined);
    await firstSeen.current;
    await secondSeen.current;
  }
});

it("R15-01 swapping the blobs directory before the lock file opens leaves zero files outside dataDir", async () => {
  const root = tmp("r15-01-swap");
  const next = tmp("r15-01-swap-next");
  const parked = tmp("r15-01-swap-park");
  mkdirSync(join(root, "blobs"), { recursive: true, mode: 0o700 });
  chmodSync(join(root, "blobs"), 0o700);
  mkdirSync(join(next, "blobs"), { recursive: true, mode: 0o700 });
  chmodSync(join(next, "blobs"), 0o700);
  const outsideBefore = filesOf(next);
  let swapped = false;
  const DiskArtifacts = await importOrFail<DiskCtor>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(root, "host-a", {
    beforeBlobMutate: () => {
      if (swapped) return;
      swapped = true;
      renameSync(join(root, "blobs"), parked);
      renameSync(join(next, "blobs"), join(root, "blobs"));
    },
  });
  const bytes = new TextEncoder().encode("r15-01 swap before lock");
  await expect(disk.put(bytes)).rejects.toMatchObject({ name: "StoreUnavailable" });
  expect(swapped).toBe(true);
  expect(filesOf(next)).toEqual(outsideBefore);
});