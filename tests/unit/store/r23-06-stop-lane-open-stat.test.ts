// R23-06: upload, read, and GC must not run open or stat on the host event loop.
// A stall of either syscall leaves claim, liveness, and empty complete under 100ms.
// scrubIoCause keeps errno codes and replaces any other error name with Error.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000B1";
const BLOCK_MS = 250;

const control = vi.hoisted(() => {
  const box = {
    stall: "" as "" | "open" | "stat",
    delayed: false,
    stopKind: "" as "claim" | "live" | "done" | "",
    stopMark: (): void => undefined,
    arm(kind: "claim" | "live" | "done"): Promise<void> {
      box.stopKind = kind;
      box.delayed = false;
      return new Promise((resolve) => { box.stopMark = resolve; });
    },
  };
  return box;
});

const pgState = vi.hoisted(() => {
  const migrations: Array<{ version: number; sha256: string }> = [];
  let lastClaimToken = "";
  const CLAIM = "ORDER BY CASE WHEN o.kind = 'stop_worker'";
  const LIVE = "AS goal_state";
  const DONE = "FROM outbox WHERE id = $1 AND tenant_id = $2 FOR UPDATE";
  class Probe {
    async connect(): Promise<void> {}
    on(): void {}
    async query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }> {
      const p = params ?? [];
      if (sql.includes("schema_migrations")) return { rows: migrations };
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
      const mark = control.stopKind === "claim" && sql.includes(CLAIM)
        ? CLAIM
        : control.stopKind === "live" && sql.includes(LIVE)
          ? LIVE
          : control.stopKind === "done" && sql.includes(DONE)
            ? DONE
            : "";
      if (mark !== "") {
        control.stopKind = "";
        control.stopMark();
        await new Promise((resolve) => { setTimeout(resolve, 40); });
      }
      if (sql.includes(CLAIM)) {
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
      if (sql.includes(DONE)) return { rows: [{ id: OUTBOX, state: "running", fresh: true, claim_token: String(p[1] ?? "") }] };
      if (sql.includes(LIVE)) {
        return {
          rows: [{
            claim_token: lastClaimToken, state: "running", goal_id: GOAL,
            task_id: "t_01JD00000000000000000000T1", fresh: true, kill_requested: false, goal_state: "classify",
          }],
        };
      }
      return { rows: [] };
    }
    async end(): Promise<void> {}
  }
  return { migrations, Probe };
});

vi.mock("pg", () => ({ default: { Client: pgState.Probe } }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  const delay = (run: () => void): void => {
    if (control.delayed) {
      run();
      return;
    }
    control.delayed = true;
    setTimeout(run, BLOCK_MS);
  };
  const blockSync = (kind: "open" | "stat", run: () => unknown): unknown => {
    if (control.stall !== kind) return run();
    const end = performance.now() + BLOCK_MS;
    while (performance.now() < end) {
      // A slow open or stat holds the host loop the way a wedged volume does.
    }
    return run();
  };
  return {
    ...actual,
    openSync: ((path: Parameters<typeof actual.openSync>[0], flags: Parameters<typeof actual.openSync>[1], mode?: Parameters<typeof actual.openSync>[2]) =>
      blockSync("open", () => actual.openSync(path, flags, mode))) as typeof actual.openSync,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0]) =>
      blockSync("stat", () => actual.lstatSync(path))) as typeof actual.lstatSync,
    fstatSync: ((fd: number) => blockSync("stat", () => actual.fstatSync(fd))) as typeof actual.fstatSync,
    open: ((...args: Parameters<typeof actual.open>) => {
      if (control.stall !== "open") return actual.open(...args);
      delay(() => { actual.open(...args); });
    }) as typeof actual.open,
    lstat: ((...args: Parameters<typeof actual.lstat>) => {
      if (control.stall !== "stat") return actual.lstat(...args);
      delay(() => { actual.lstat(...args); });
    }) as typeof actual.lstat,
    fstat: ((...args: Parameters<typeof actual.fstat>) => {
      if (control.stall !== "stat") return actual.fstat(...args);
      delay(() => { actual.fstat(...args); });
    }) as typeof actual.fstat,
  };
});

interface Claimed { claim_token: string }
interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  assertCommandLive(outboxId: string, token: string): Promise<{ live: boolean }>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
}
interface GenerationHandle { dev: number; ino: number; close(): void }
interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
  inspectGenerationAsync(sha: string): Promise<GenerationHandle | null>;
  removeGenerationAsync(sha: string, candidate: GenerationHandle | null): Promise<void>;
}

const STOP = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };

async function openStore(dataRoot: string): Promise<Store> {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Array<{ version: number; sha256: string }>
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const EventStoreFactory = await importOrFail<
    { create(kind: string, config: unknown, options?: unknown): Store }
  >("src/infra/store/index.ts", "EventStoreFactory");
  pgState.migrations.splice(0, pgState.migrations.length, ...listMigrationFiles(repoPath("migrations")));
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

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a");
}

async function lane<T>(
  kind: "claim" | "live" | "done",
  stop: () => Promise<T>,
  disk: () => Promise<unknown>,
): Promise<T> {
  const entered = control.arm(kind);
  const started = performance.now();
  const pending = stop();
  await entered;
  const diskStarted = performance.now();
  const running = disk();
  const value = await pending;
  expect(performance.now() - started, kind).toBeLessThan(100);
  await running;
  expect(performance.now() - diskStarted, kind).toBeGreaterThanOrEqual(200);
  control.stall = "";
  return value;
}

async function exercise(stall: "open" | "stat"): Promise<void> {
  const dir = tmp(`r23-06-${stall}`);
  const store = await openStore(dir);
  const disk = await openDisk(dir);
  const body = new TextEncoder().encode(`r23-06-${stall}-read`);
  const staged = await disk.stageAsync(body);
  await disk.publishAsync(staged.sha256);
  const next = await disk.stageAsync(new TextEncoder().encode(`r23-06-${stall}-publish`));
  await store.claimCommands(STOP);
  try {
    control.stall = stall;
    const claimed = await lane("claim", () => store.claimCommands(STOP), () => disk.readAsync(staged.sha256));
    const token = claimed[0]!.claim_token;
    control.stall = stall;
    await lane("live", () => store.assertCommandLive(OUTBOX, token), () => disk.publishAsync(next.sha256));
    const handle = await disk.inspectGenerationAsync(staged.sha256);
    control.stall = stall;
    await lane("done", () => store.completeCommand(OUTBOX, token, []), () => disk.removeGenerationAsync(staged.sha256, handle));
  } finally {
    control.stall = "";
    await store.dispose();
  }
}

it("R23-06 a stalled open leaves claim, liveness, and empty complete under 100ms", async () => {
  await exercise("open");
}, 60_000);

it("R23-06 a stalled stat leaves claim, liveness, and empty complete under 100ms", async () => {
  await exercise("stat");
}, 60_000);

it("R23-06 scrubIoCause keeps errno tags and drops arbitrary error names", async () => {
  const scrubIoCause = await importOrFail<
    (error: unknown) => Error | undefined
  >("src/infra/store/errors.ts", "scrubIoCause");
  const leaked = new Error("open failed");
  leaked.name = "HostPathLeak";
  const scrubbed = scrubIoCause(leaked);
  expect(scrubbed?.name).toBe("Error");
  expect(scrubbed?.message).toBe("Error");
  const eio = new Error("EIO: failed") as NodeJS.ErrnoException;
  eio.code = "EIO";
  const kept = scrubIoCause(eio) as NodeJS.ErrnoException | undefined;
  expect(kept?.code).toBe("EIO");
  expect(kept?.name).toBe("EIO");
  expect(kept?.message).not.toMatch(/\/Users\//);
});
