// R19-01: cold prefix creation, createGoal evidence sealing, directory scans and
// temp cleanup must not run blocking filesystem I/O on the Node event loop. The
// stop lane (claim, liveness, empty complete) runs on its own connection, but a
// synchronous syscall on the shared loop still stalls it, so a slow volume must
// never reach the synchronous fs entry points on these paths.
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000B1";
const REQUEST = "r_01JD00000000000000000000R1";
const HASH = "ab".repeat(32);

/** Bodies whose hash prefix is not on disk yet, so every upload creates one. */
function coldBodies(count: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  const used = new Set<string>();
  for (let index = 0; out.length < count && index < 20_000; index += 1) {
    const body = new TextEncoder().encode(`r19-01-stall-${index}`);
    const prefix = createHash("sha256").update(body).digest("hex").slice(0, 2);
    if (used.has(prefix)) continue;
    used.add(prefix);
    out.push(body);
  }
  return out;
}

const control = vi.hoisted(() => {
  interface Gate {
    readonly entered: Promise<void>;
    enter(): Promise<void>;
    open(): void;
  }
  const box = {
    mode: "idle" as "idle" | "trace" | "slow",
    /** Every fs entry point the mock saw, in call order. */
    trace: [] as string[],
    /** Synchronous entry points that busy-wait, holding the event loop. */
    stall: [] as string[],
    blockMs: 0,
    fsync: null as Gate | null,
    blobLock: null as Gate | null,
    /** When armed, constructing a SQLite lock busy-waits blockMs: a slow volume opening the lock file. */
    sqliteStall: false,
    /**
     * When armed, a lease row is still live. The default empty reply makes the
     * next putArtifact treat every earlier blob as reclaimable and unlink it.
     */
    liveLease: false,
    /** Which stop op the next matching statement belongs to. */
    stopKind: "" as "claim" | "live" | "done" | "",
    stopMark: (): void => undefined,
    stopDelayMs: 40,
    reset(mode: "idle" | "trace" | "slow"): void {
      box.mode = mode;
      box.trace = [];
      box.stall = [];
      box.blockMs = 0;
      box.fsync = null;
      box.blobLock = null;
      box.sqliteStall = false;
      box.liveLease = false;
      box.stopKind = "";
      box.stopMark = () => undefined;
      box.stopDelayMs = 40;
    },
    /** Arms the stop-op delay and resolves once its statement is in flight. */
    armStop(kind: "claim" | "live" | "done"): Promise<void> {
      box.stopKind = kind;
      return new Promise((resolve) => { box.stopMark = resolve; });
    },
    gate(): Gate {
      let mark = (): void => undefined;
      let release = (): void => undefined;
      const entered = new Promise<void>((resolve) => { mark = resolve; });
      const held = new Promise<void>((resolve) => { release = resolve; });
      return {
        entered,
        enter: (): Promise<void> => { mark(); return held; },
        open: (): void => { release(); },
      };
    },
  };
  box.reset("idle");
  return box;
});

const pgState = vi.hoisted(() => {
  const clients: Probe[] = [];
  const migrations: Array<{ version: number; sha256: string }> = [];
  let lastClaimToken = "";
  const CLAIM_MARK = "ORDER BY CASE WHEN o.kind = 'stop_worker'";
  const LIVE_MARK = "AS goal_state";
  const DONE_MARK = "FROM outbox WHERE id = $1 AND tenant_id = $2 FOR UPDATE";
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
      // Park the stop op under test on its own first statement, so the test can
      // start the filesystem stall while the op is still unanswered.
      const stopMark = control.stopKind === "claim" && sql.includes(CLAIM_MARK)
        ? CLAIM_MARK
        : control.stopKind === "live" && sql.includes(LIVE_MARK)
          ? LIVE_MARK
          : control.stopKind === "done" && sql.includes(DONE_MARK)
            ? DONE_MARK
            : "";
      if (stopMark !== "") {
        control.stopKind = "";
        control.stopMark();
        // A real asynchronous boundary: only a free event loop can answer it.
        await new Promise((resolve) => { setTimeout(resolve, control.stopDelayMs); });
      }
      // Park createGoal before it seals its evidence, so the test can start the
      // stall while the goal transaction is still open.
      if (control.blobLock !== null && sql.includes("pg_advisory_xact_lock") && String(p[0] ?? "").startsWith("blob:")) {
        const gate = control.blobLock;
        control.blobLock = null;
        await gate.enter();
        return { rows: [] };
      }
      if (sql.includes(CLAIM_MARK)) {
        return {
          rows: [{
            id: OUTBOX, goal_id: GOAL, kind: "stop_worker",
            task_id: "t_01JD00000000000000000000T1", attempts: 0, slot_held: false,
            payload: { task_id: "t_01JD00000000000000000000T1", reason: "stop", grace_ms: 5000 },
            idem_key: "stop_worker:t_01JD00000000000000000000T1", rearm_count: 0,
            spawn_intent_at: null, spawn_host: null, kill_requested: false,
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
      if (sql.includes(DONE_MARK)) {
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
      if (sql.includes("SELECT reclaimed FROM blob_leases")) {
        return { rows: control.liveLease ? [{ reclaimed: false }] : [] };
      }
      if (sql.includes(LIVE_MARK)) {
        return {
          rows: [{
            claim_token: lastClaimToken, state: "running", goal_id: GOAL,
            task_id: "t_01JD00000000000000000000T1", fresh: true, kill_requested: false, goal_state: "classify",
          }],
        };
      }
      if (sql.includes("SELECT 1 FROM outbox") && sql.includes("kind = 'stop_worker'")) return { rows: [{ ok: 1 }] };
      return { rows: [] };
    }
    async end(): Promise<void> { this.ended += 1; }
  }
  return { clients, migrations, Probe };
});

vi.mock("pg", () => ({ default: { Client: pgState.Probe } }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const mkdirSyncImpl = actual["mkdirSync"] as (path: string, options?: unknown) => void;
  const fsyncSyncImpl = actual["fsyncSync"] as (fd: number) => void;
  const readSyncImpl = actual["readSync"] as (...args: unknown[]) => number;
  const writeSyncImpl = actual["writeSync"] as (...args: unknown[]) => number;
  const readdirSyncImpl = actual["readdirSync"] as (path: string) => string[];
  const unlinkSyncImpl = actual["unlinkSync"] as (path: string) => void;
  const mkdirImpl = actual["mkdir"] as (path: string, options: unknown, cb: (error: unknown) => void) => void;
  const readdirImpl = actual["readdir"] as (path: string, cb: (error: unknown, names: string[]) => void) => void;
  const lstatImpl = actual["lstat"] as (path: string, cb: (error: unknown, info: unknown) => void) => void;
  const unlinkImpl = actual["unlink"] as (path: string, cb: (error: unknown) => void) => void;
  const fsyncImpl = actual["fsync"] as (fd: number, cb: (error: unknown) => void) => void;
  const readImpl = actual["read"] as (...args: unknown[]) => void;
  const writeImpl = actual["write"] as (...args: unknown[]) => void;
  const seen = (name: string, run: () => unknown): unknown => {
    control.trace.push(name);
    return run();
  };
  /** A synchronous syscall that holds the event loop for `blockMs`. */
  const stall = (name: string, run: () => unknown): unknown => {
    if (control.mode === "trace") return seen(name, run);
    if (control.mode !== "slow" || !control.stall.includes(name)) return run();
    control.trace.push(name);
    const end = performance.now() + control.blockMs;
    while (performance.now() < end) {
      // Busy-wait: this is what a slow blocking syscall does to the loop.
    }
    return run();
  };
  return {
    ...actual,
    mkdirSync: (path: string, options?: unknown) => stall("mkdirSync", () => mkdirSyncImpl(path, options)),
    fsyncSync: (fd: number) => stall("fsyncSync", () => fsyncSyncImpl(fd)),
    readSync: (...args: unknown[]) => stall("readSync", () => readSyncImpl(...args)),
    writeSync: (...args: unknown[]) => stall("writeSync", () => writeSyncImpl(...args)),
    readdirSync: (path: string) => stall("readdirSync", () => readdirSyncImpl(path)),
    unlinkSync: (path: string) => stall("unlinkSync", () => unlinkSyncImpl(path)),
    mkdir: (path: string, options: unknown, cb: (error: unknown) => void) => {
      if (control.mode === "trace") { control.trace.push("mkdir"); mkdirImpl(path, options, cb); return; }
      mkdirImpl(path, options, cb);
    },
    readdir: (path: string, cb: (error: unknown, names: string[]) => void) => {
      if (control.mode === "trace") { control.trace.push("readdir"); readdirImpl(path, cb); return; }
      readdirImpl(path, cb);
    },
    lstat: (path: string, cb: (error: unknown, info: unknown) => void) => {
      if (control.mode === "trace") { control.trace.push("lstat"); lstatImpl(path, cb); return; }
      lstatImpl(path, cb);
    },
    unlink: (path: string, cb: (error: unknown) => void) => {
      if (control.mode === "trace") { control.trace.push("unlink"); unlinkImpl(path, cb); return; }
      unlinkImpl(path, cb);
    },
    fsync: (fd: number, cb: (error: unknown) => void) => {
      if (control.mode === "trace") { control.trace.push("fsync"); fsyncImpl(fd, cb); return; }
      if (control.fsync !== null) {
        const gate = control.fsync;
        control.fsync = null;
        void gate.enter().then(() => { fsyncImpl(fd, cb); }, () => undefined);
        return;
      }
      fsyncImpl(fd, cb);
    },
    read: (...args: unknown[]) => {
      if (control.mode === "trace") { control.trace.push("read"); }
      return readImpl(...args);
    },
    write: (...args: unknown[]) => {
      if (control.mode === "trace") { control.trace.push("write"); }
      return writeImpl(...args);
    },
  };
});

// A slow volume opening the .blob-fs.lock file. The store must run this off the
// Node event loop, so a real worker holds the DatabaseSync; this main-thread
// double only proves the synchronous open never runs here (R20-01).
vi.mock("node:sqlite", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const RealDatabaseSync = actual["DatabaseSync"] as new (path: string) => { exec(sql: string): void; close(): void };
  return {
    ...actual,
    DatabaseSync: class {
      private readonly db: { exec(sql: string): void; close(): void };
      constructor(path: string) {
        if (control.sqliteStall) {
          // Busy-wait: this is what a slow blocking syscall does to the loop.
          const end = performance.now() + control.blockMs;
          while (performance.now() < end) {}
        }
        this.db = new RealDatabaseSync(path);
      }
      exec(sql: string): void { this.db.exec(sql); }
      close(): void { this.db.close(); }
    },
  };
});

interface Claimed { outbox_id: string; claim_token: string }
interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  createGoal(
    input: {
      draft: Record<string, unknown>;
      artifacts: readonly { kind: string; sha256: string }[];
      audit: Record<string, unknown>;
    },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  assertCommandLive(outboxId: string, token: string): Promise<{ live: boolean }>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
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

function limitKeys(): string[] {
  return [
    "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps",
    "max_rejections_per_phase", "max_turn_failures_per_phase", "max_retry_per_step",
    "max_replan", "max_aborts_per_phase", "turn_token_reserve", "guard_repeat_tool_n",
    "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
    "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max",
    "guard_output_bytes_max",
  ];
}

function limits(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of limitKeys()) out[key] = key === "guard_output_bytes_max" ? 1024 : 1;
  return out;
}

function goalDraft(ref: string, sha: string): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: {
      source: "api", external_ref: ref, trigger: "manual", objective: "seal the evidence",
      target: {
        kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
        base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: HASH },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
      limits_snapshot: limits(), worker_kind: "mock", sandbox_kind: "worktree",
      flags_snapshot: {
        "worker.real": false, "sandbox.container": false, "review.llm": false,
        "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
      },
      evidence: [`artifact:${sha}`], mock_output: null, request_hash: HASH,
    },
  };
}

const AUDIT = { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST };
const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };

/**
 * A filesystem stall the test starts, parks, and then releases. `entered`
 * resolves once the operation under test is parked inside the asynchronous
 * filesystem call; `release` lets it run into the synchronous stall.
 */
interface Stall {
  readonly entered: Promise<void>;
  release(): void;
  readonly done: Promise<unknown>;
}

/**
 * Runs one stop-lane op while `stall` holds the event loop with blocking
 * filesystem I/O, and asserts the op still answers inside the 100ms budget.
 */
async function stopUnderStall<T>(
  kind: "claim" | "live" | "done",
  stall: () => Stall,
  op: () => Promise<T>,
  label: string,
): Promise<T> {
  const entered = control.armStop(kind);
  const started = performance.now();
  const pending = op();
  await entered;
  const holding = stall();
  await holding.entered;
  holding.release();
  // The stop op answers only once the event loop is free again. A synchronous
  // syscall on this path holds it for the whole stall.
  const value = await pending;
  expect(performance.now() - started, label).toBeLessThan(100);
  await holding.done.catch(() => undefined);
  return value;
}

it("R19-01 cold prefix creation, evidence sealing, scans and cleanup stay off the event loop", async () => {
  control.reset("trace");
  const dataRoot = tmp("r19-01-trace");
  const store = await openStore(dataRoot);
  control.trace = [];
  const body = new TextEncoder().encode("r19-01-trace-body");
  const written = await store.putBlob(body);
  const created = await store.createGoal({
    draft: goalDraft("r19-01-trace-ref", written.sha256),
    artifacts: [{ kind: "ci_log", sha256: written.sha256 }],
    audit: AUDIT,
  }, { max_active: 8 });
  expect(created.created).toBe(true);
  const seen = [...control.trace];
  // Directory fsync and the readback reached the libuv threadpool. The staged
  // bytes are written in the anchored child, so the parent trace has no bulk
  // write of its own. Nothing on these paths stayed synchronous.
  expect(seen).toContain("fsync");
  expect(seen).toContain("read");
  for (const name of ["mkdirSync", "fsyncSync", "readSync", "writeSync", "readdirSync"]) {
    expect(seen, `${name} stayed on the event loop`).not.toContain(name);
  }
  await store.dispose();
}, 20_000);

it("R19-01 a cold first upload under stalled blocking I/O keeps claim, liveness and empty complete under 100ms", async () => {
  control.reset("slow");
  const dataRoot = tmp("r19-01-cold");
  const store = await openStore(dataRoot);
  control.stall = ["mkdirSync", "fsyncSync"];
  control.blockMs = 250;
  const bodies = coldBodies(4);
  // Warm the stop pool and the reap path once, so the measured claims pay only
  // their own latency and not the first-checkout cost.
  await store.claimCommands(STOP_QUERY);
  const coldUpload = (): Stall => {
    const body = bodies.shift();
    if (body === undefined) throw new Error("cold body exhausted");
    const gate = control.gate();
    control.fsync = gate;
    const done = store.putArtifact(GOAL, "ci_log", body).then(() => undefined, (error: unknown) => error);
    return { entered: gate.entered, release: () => gate.open(), done };
  };
  try {
    const claimed = await stopUnderStall("claim", coldUpload, () => store.claimCommands(STOP_QUERY), "cold claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await stopUnderStall("live", coldUpload, () => store.assertCommandLive(OUTBOX, token), "cold liveness");
    await stopUnderStall("done", coldUpload, () => store.completeCommand(OUTBOX, token, []), "cold complete");
  } finally {
    control.fsync?.open();
    await store.dispose();
  }
}, 30_000);

it("R19-01 createGoal evidence sealing under stalled blocking I/O keeps claim, liveness and empty complete under 100ms", async () => {
  control.reset("slow");
  const dataRoot = tmp("r19-01-seal");
  const store = await openStore(dataRoot);
  const body = new TextEncoder().encode("r19-01-seal-body");
  const written = await store.putBlob(body);
  control.stall = ["readSync"];
  control.blockMs = 250;
  const sha = written.sha256;
  const refs = ["r19-01-seal-a", "r19-01-seal-b", "r19-01-seal-c", "r19-01-seal-d"];
  await store.claimCommands(STOP_QUERY);
  const seal = (): Stall => {
    const ref = refs.shift();
    if (ref === undefined) throw new Error("seal ref exhausted");
    const gate = control.gate();
    control.blobLock = gate;
    const done = store.createGoal({
      draft: goalDraft(ref, sha),
      artifacts: [{ kind: "ci_log", sha256: sha }],
      audit: AUDIT,
    }, { max_active: 8 }).then(() => undefined, (error: unknown) => error);
    return { entered: gate.entered, release: () => gate.open(), done };
  };
  try {
    const claimed = await stopUnderStall("claim", seal, () => store.claimCommands(STOP_QUERY), "seal claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await stopUnderStall("live", seal, () => store.assertCommandLive(OUTBOX, token), "seal liveness");
    await stopUnderStall("done", seal, () => store.completeCommand(OUTBOX, token, []), "seal complete");
  } finally {
    control.blobLock?.open();
    await store.dispose();
  }
}, 30_000);

it("R19-01 the cold prefix is created and the blob reads back on the same data directory", async () => {
  control.reset("idle");
  const dataRoot = tmp("r19-01-round");
  const store = await openStore(dataRoot);
  const body = new TextEncoder().encode("r19-01-round-body");
  const written = await store.putBlob(body);
  const prefix = written.sha256.slice(0, 2);
  expect(existsSync(join(dataRoot, "blobs", prefix))).toBe(true);
  const sealed = await store.createGoal({
    draft: goalDraft("r19-01-round-ref", written.sha256),
    artifacts: [{ kind: "ci_log", sha256: written.sha256 }],
    audit: AUDIT,
  }, { max_active: 8 });
  expect(sealed.created).toBe(true);
  await store.dispose();
}, 20_000);

it("R20-01 an eligible stale temp is swept off the event loop, keeping the stop lane under 100ms", async () => {
  control.reset("slow");
  const dataRoot = tmp("r20-01-sweep");
  const store = await openStore(dataRoot);
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => { stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }> }
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(dataRoot, "host-a");
  // The stale temp cleanup's directory fsync used to run synchronously on the
  // event loop, so a slow volume stalled the stop lane while it swept (R20-01).
  control.stall = ["fsyncSync"];
  control.blockMs = 250;
  await store.claimCommands(STOP_QUERY);
  let planted = 0;
  try {
    // Each stop op runs while the sweep reclaims a freshly planted stale temp:
    // a leaf this host wrote under a pid that no longer exists.
    const sweep = (): Stall => {
      planted += 1;
      const stale = `.tmp-host-a-999999-dead${planted}`;
      writeFileSync(join(dataRoot, "blobs", stale), new Uint8Array([planted]));
      const done = disk.stageAsync(new TextEncoder().encode(`r20-01-sweep-${planted}`))
        .then(() => undefined, (error: unknown) => error);
      return { entered: Promise.resolve(), release: () => undefined, done };
    };
    const claimed = await stopUnderStall("claim", sweep, () => store.claimCommands(STOP_QUERY), "sweep claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await stopUnderStall("live", sweep, () => store.assertCommandLive(OUTBOX, token), "sweep liveness");
    await stopUnderStall("done", sweep, () => store.completeCommand(OUTBOX, token, []), "sweep complete");
  } finally {
    await store.dispose();
  }
  // Every planted stale temp was actually reclaimed, not deferred to a later sweep.
  for (let index = 1; index <= planted; index += 1) {
    expect(existsSync(join(dataRoot, "blobs", `.tmp-host-a-999999-dead${index}`))).toBe(false);
  }
}, 40_000);

it("R20-01 stalled publish/reclaim lock I/O keeps the stop lane under 100ms", async () => {
  control.reset("slow");
  // A slow volume opening the .blob-fs.lock file. The lock I/O must run off the
  // event loop, so this synchronous open never stalls the stop lane (R20-01).
  control.sqliteStall = true;
  control.blockMs = 250;
  const dataRoot = tmp("r20-01-lock");
  const store = await openStore(dataRoot);
  await store.claimCommands(STOP_QUERY);
  const bodies = coldBodies(3);
  try {
    // Each publish parks at its per-sha advisory lock, right before the blob
    // lock is opened; releasing it drives the lock open under the slow volume.
    const lockStall = (): Stall => {
      const body = bodies.shift();
      if (body === undefined) throw new Error("lock body exhausted");
      const gate = control.gate();
      control.blobLock = gate;
      const done = store.putArtifact(GOAL, "ci_log", body).then(() => undefined, (error: unknown) => error);
      return { entered: gate.entered, release: () => gate.open(), done };
    };
    const claimed = await stopUnderStall("claim", lockStall, () => store.claimCommands(STOP_QUERY), "lock claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await stopUnderStall("live", lockStall, () => store.assertCommandLive(OUTBOX, token), "lock liveness");
    await stopUnderStall("done", lockStall, () => store.completeCommand(OUTBOX, token, []), "lock complete");
  } finally {
    control.blobLock?.open();
    control.sqliteStall = false;
    await store.dispose();
  }
}, 40_000);

it("R21-01 a slow unlink during stale-temp sweep stays off the stop lane and the sweep succeeds", async () => {
  control.reset("slow");
  // Delay the unlink itself. A main-thread unlinkSync holds the stop lane for
  // the whole busy-wait; the off-loop unlink reads C2_OFFLOOP_STALL_MS instead.
  control.stall = ["unlinkSync"];
  control.blockMs = 300;
  process.env["C2_OFFLOOP_STALL_MS"] = "300";
  const dataRoot = tmp("r21-01-unlink");
  const store = await openStore(dataRoot);
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => { stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }> }
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(dataRoot, "host-a");
  await store.claimCommands(STOP_QUERY);
  let planted = 0;
  const uploads: Promise<{ sha256: string; bytes: number }>[] = [];
  const durations: number[] = [];
  try {
    const sweep = (): Stall => {
      planted += 1;
      const stale = `.tmp-host-a-999999-dead${planted}`;
      writeFileSync(join(dataRoot, "blobs", stale), new Uint8Array([planted]));
      const started = performance.now();
      const pending = disk.stageAsync(new TextEncoder().encode(`r21-01-sweep-${planted}`));
      uploads.push(pending);
      durations.push(0);
      const index = durations.length - 1;
      const done = pending.then((value) => {
        durations[index] = performance.now() - started;
        return value;
      });
      return { entered: Promise.resolve(), release: () => undefined, done };
    };
    const claimed = await stopUnderStall("claim", sweep, () => store.claimCommands(STOP_QUERY), "unlink claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await stopUnderStall("live", sweep, () => store.assertCommandLive(OUTBOX, token), "unlink liveness");
    await stopUnderStall("done", sweep, () => store.completeCommand(OUTBOX, token, []), "unlink complete");
    const written = await Promise.all(uploads);
    expect(written).toHaveLength(planted);
    for (const row of written) expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(250);
  } finally {
    delete process.env["C2_OFFLOOP_STALL_MS"];
    await Promise.all(uploads.map((item) => item.then(() => undefined, () => undefined)));
    await store.dispose();
  }
  for (let index = 1; index <= planted; index += 1) {
    expect(existsSync(join(dataRoot, "blobs", `.tmp-host-a-999999-dead${index}`))).toBe(false);
  }
}, 40_000);

it("R21-01 a slow worker sqlite open and commit stays off the stop lane and the upload succeeds", async () => {
  control.reset("slow");
  // The delay is inside the worker that actually opens and commits the lock,
  // not the main-thread DatabaseSync double. Publish and the generation
  // rotate each pay 300ms at open and 300ms at commit.
  process.env["C2_OFFLOOP_STALL_MS"] = "300";
  control.liveLease = true;
  const dataRoot = tmp("r21-01-worker");
  const store = await openStore(dataRoot);
  await store.claimCommands(STOP_QUERY);
  const bodies = coldBodies(3);
  const uploads: Promise<{ sha256: string; bytes: number; duplicate: boolean }>[] = [];
  const durations: number[] = [];
  try {
    const lockStall = (): Stall => {
      const body = bodies.shift();
      if (body === undefined) throw new Error("worker body exhausted");
      const started = performance.now();
      const pending = store.putArtifact(GOAL, "ci_log", body);
      uploads.push(pending);
      durations.push(0);
      const index = durations.length - 1;
      const done = pending.then((value) => {
        durations[index] = performance.now() - started;
        return value;
      });
      return { entered: Promise.resolve(), release: () => undefined, done };
    };
    const claimed = await stopUnderStall("claim", lockStall, () => store.claimCommands(STOP_QUERY), "worker claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await stopUnderStall("live", lockStall, () => store.assertCommandLive(OUTBOX, token), "worker liveness");
    await stopUnderStall("done", lockStall, () => store.completeCommand(OUTBOX, token, []), "worker complete");
    const written = await Promise.all(uploads);
    expect(written).toHaveLength(3);
    for (const row of written) {
      expect(row.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(row.duplicate).toBe(false);
      expect(existsSync(join(dataRoot, "blobs", row.sha256.slice(0, 2), row.sha256))).toBe(true);
    }
    // publish and the generation rotate each open the lock and commit it.
    // 300ms at the real worker open plus 300ms at its commit, twice, is 1200ms.
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(1100);
  } finally {
    delete process.env["C2_OFFLOOP_STALL_MS"];
    control.liveLease = false;
    await Promise.all(uploads.map((item) => item.then(() => undefined, () => undefined)));
    await store.dispose();
  }
}, 40_000);

it("R22-05 production GC and upload cleanup stay off the stop lane", async () => {
  control.reset("slow");
  control.liveLease = true;
  const dataRoot = tmp("r22-05-gc");
  const store = await openStore(dataRoot);
  const bodies = ["r22-05-gc-a", "r22-05-gc-b", "r22-05-gc-c", "r22-05-gc-d"].map((text) => new TextEncoder().encode(text));
  const published: Array<{ sha256: string; generation: { dev: number; ino: number; close(): void } }> = [];
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => {
    inspectGenerationAsync(sha: string): Promise<{ dev: number; ino: number; close(): void } | null>;
    removeGenerationAsync(sha: string, candidate: { dev: number; ino: number; close(): void } | null): Promise<void>;
    stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
    discardAsync(sha: string): Promise<void>;
  }>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(dataRoot, "host-a");
  for (const body of bodies) {
    const written = await store.putBlob(body);
    const generation = await disk.inspectGenerationAsync(written.sha256);
    if (generation === null) throw new Error("missing generation");
    published.push({ sha256: written.sha256, generation });
  }
  const staged = await disk.stageAsync(new TextEncoder().encode("r22-05-cleanup"));
  await store.claimCommands(STOP_QUERY);
  const warmup = published.pop();
  if (warmup === undefined) throw new Error("missing warmup generation");
  await disk.removeGenerationAsync(warmup.sha256, warmup.generation);
  warmup.generation.close();
  control.stall = ["unlinkSync"];
  control.blockMs = 300;
  process.env["C2_OFFLOOP_STALL_MS"] = "300";
  const durations: number[] = [];
  let next = 0;
  const runGc = (): Stall => {
    const item = published[next];
    next += 1;
    if (item === undefined) throw new Error("gc body exhausted");
    const started = performance.now();
    const pending = disk.removeGenerationAsync(item.sha256, item.generation).then(() => {
      durations.push(performance.now() - started);
    }, () => {
      durations.push(performance.now() - started);
    });
    return { entered: Promise.resolve(), release: () => undefined, done: pending };
  };
  const measure = async <T>(kind: "claim" | "live" | "done", op: () => Promise<T>, work: () => Stall, label: string): Promise<T> => {
    const entered = control.armStop(kind);
    const started = performance.now();
    const pending = op();
    await entered;
    const holding = work();
    await holding.entered;
    holding.release();
    const value = await pending;
    expect(performance.now() - started, label).toBeLessThan(100);
    await holding.done;
    return value;
  };
  try {
    const cleanup = (): Stall => {
      const pending = disk.discardAsync(staged.sha256).then(() => undefined, () => undefined);
      return { entered: Promise.resolve(), release: () => undefined, done: pending };
    };
    const claimed = await measure("claim", () => store.claimCommands(STOP_QUERY), cleanup, "cleanup claim");
    expect(claimed.length).toBe(1);
    const token = claimed[0]!.claim_token;
    await measure("live", () => store.assertCommandLive(OUTBOX, token), runGc, "gc liveness");
    await measure("done", () => store.completeCommand(OUTBOX, token, []), runGc, "gc complete");
    await measure("claim", () => store.claimCommands(STOP_QUERY), runGc, "gc claim");
    expect(control.trace, "production GC unlinked on the event loop").not.toContain("unlinkSync");
    expect(Math.min(...durations)).toBeGreaterThanOrEqual(250);
    for (const item of published) {
      expect(existsSync(join(dataRoot, "blobs", item.sha256.slice(0, 2), item.sha256))).toBe(false);
    }
    const stagedNames = readdirSync(join(dataRoot, "blobs", staged.sha256.slice(0, 2)));
    expect(stagedNames.some((name) => name.startsWith(".tmp-"))).toBe(false);
  } finally {
    delete process.env["C2_OFFLOOP_STALL_MS"];
    control.liveLease = false;
    control.stopDelayMs = 40;
    for (const item of published) item.generation.close();
    await store.dispose();
  }
}, 40_000);
