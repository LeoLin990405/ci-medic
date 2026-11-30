// R25-05: realpath on the artifact path must leave the host loop. The stop
// lane is timed only after the stalled realpath has been entered, and the
// stall is held until claim/live/done each finish.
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
    stall: false,
    entered: 0,
    stopKind: "" as "claim" | "live" | "done" | "",
    stopMark: (): void => undefined,
    realpathMark: (): void => undefined,
    arm(kind: "claim" | "live" | "done"): Promise<void> {
      box.stopKind = kind;
      return new Promise((resolve) => { box.stopMark = resolve; });
    },
    armRealpath(): Promise<void> {
      return new Promise((resolve) => { box.realpathMark = resolve; });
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
      if (sql.includes("SUM(byte_size)") || sql.includes("count(*)")) return { rows: [{ n: 0 }] };
      if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
      return { rows: [] };
    }
    async end(): Promise<void> {}
  }
  return { migrations, Probe };
});

vi.mock("pg", () => ({ default: { Client: pgState.Probe } }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  const blockSync = (run: () => unknown): unknown => {
    if (!control.stall) return run();
    control.entered += 1;
    control.realpathMark();
    const end = performance.now() + BLOCK_MS;
    while (performance.now() < end) {
      // Wedged realpath holds the host loop the way a wedged volume does.
    }
    return run();
  };
  return {
    ...actual,
    realpath: ((path: Parameters<typeof actual.realpath>[0], options: Parameters<typeof actual.realpath>[1], cb?: Parameters<typeof actual.realpath>[2]) => {
      if (typeof options === "function") {
        const done = options;
        if (!control.stall) return actual.realpath(path, done);
        control.entered += 1;
        control.realpathMark();
        setTimeout(() => { actual.realpath(path, done); }, BLOCK_MS);
        return;
      }
      if (!control.stall) return actual.realpath(path, options, cb as never);
      control.entered += 1;
      control.realpathMark();
      setTimeout(() => { actual.realpath(path, options, cb as never); }, BLOCK_MS);
    }) as typeof actual.realpath,
    realpathSync: ((path: Parameters<typeof actual.realpathSync>[0], options?: Parameters<typeof actual.realpathSync>[1]) =>
      blockSync(() => actual.realpathSync(path, options as never))) as typeof actual.realpathSync,
  };
});

interface Claimed { claim_token: string }
interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  assertCommandLive(outboxId: string, token: string): Promise<{ live: boolean }>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean }>;
}
interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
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

async function lane<T>(kind: "claim" | "live" | "done", stop: () => Promise<T>, disk: () => Promise<unknown>): Promise<T> {
  const enteredStop = control.arm(kind);
  const enteredDisk = control.armRealpath();
  control.entered = 0;
  control.stall = true;
  const running = disk().then(() => undefined, (error: unknown) => error);
  await enteredDisk;
  expect(control.entered, "disk work never entered the stalled realpath").toBeGreaterThan(0);
  const started = performance.now();
  const pending = stop();
  await enteredStop;
  const value = await pending;
  const elapsed = performance.now() - started;
  expect(control.stall, "stall was released before the stop lane returned").toBe(true);
  control.stall = false;
  const diskError = await running;
  expect(elapsed, kind).toBeLessThan(100);
  if (diskError !== undefined) throw diskError;
  return value;
}

it("R25-05 a stalled realpath leaves claim, live, and empty complete under 100ms", async () => {
  const dir = tmp("r25-05-realpath");
  const store = await openStore(dir);
  const disk = await openDisk(dir);
  const prepared: Array<{ publish: string; cold: Uint8Array; read: string }> = [];
  for (let index = 0; index < 3; index += 1) {
    const publishStaged = await disk.stageAsync(new TextEncoder().encode(`r25-05-publish-${index}`));
    await disk.publishAsync(publishStaged.sha256);
    prepared.push({
      publish: publishStaged.sha256,
      cold: new TextEncoder().encode(`r25-05-cold-${index}`),
      read: publishStaged.sha256,
    });
  }
  await store.claimCommands(STOP);
  const work = (index: number): Promise<unknown> => {
    const item = prepared[index]!;
    return Promise.all([
      store.putBlob(item.cold),
      disk.readAsync(item.read),
      disk.stageAsync(new TextEncoder().encode(`r25-05-stage-${index}`)).then((staged) => disk.publishAsync(staged.sha256)),
    ]);
  };
  try {
    const claimed = await lane("claim", () => store.claimCommands(STOP), () => work(0));
    const token = claimed[0]!.claim_token;
    await lane("live", () => store.assertCommandLive(OUTBOX, token), () => work(1));
    await lane("done", () => store.completeCommand(OUTBOX, token, []), () => work(2));
  } finally {
    control.stall = false;
    await store.dispose();
  }
}, 60_000);
