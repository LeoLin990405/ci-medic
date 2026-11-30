// R29-02: every sweep deletion runs in an anchored child, off the host event
// loop, and the 30-second mtime rule is gone. A staged entry is removed only
// when this host recorded a dead local pid for it, or when it is at least 24h
// old. Another host's entry, or a live local process's entry, survives a sweep.
import { chmodSync, existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r29-02-body");
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000B1";
const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };
const HOUR = 60 * 60 * 1000;

const control = vi.hoisted(() => ({ rmStallMs: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realRm = actual.rmSync;
  return {
    ...actual,
    rmSync: ((path: Parameters<typeof realRm>[0], options?: Parameters<typeof realRm>[1]) => {
      const ms = control.rmStallMs;
      if (ms > 0) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          // A slow recursive removal on the host thread.
        }
      }
      return realRm(path, options);
    }) as typeof realRm,
  };
});

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

interface Claimed {
  outbox_id: string;
  claim_token: string;
}

interface Store {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  schedulerAlive(windowS: number): Promise<boolean>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean; reason?: string }>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a");
}

function age(path: string, ms: number): void {
  const then = new Date(Date.now() - ms);
  utimesSync(path, then, then);
}

function dirNamed(root: string, name: string): string {
  const path = join(root, "blobs", name);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(join(path, "sentinel"), name);
  age(path, 31_000);
  age(join(path, "sentinel"), 31_000);
  return path;
}

function claimDb(): {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  on(): void;
  end(): Promise<void>;
} {
  let token = "";
  return {
    on() { return undefined; },
    async end() { return undefined; },
    async query(sql: string, params: readonly unknown[] = []) {
      if (sql.includes("ORDER BY CASE WHEN o.kind = 'stop_worker'")) {
        return {
          rows: [{
            id: OUTBOX, goal_id: GOAL, kind: "stop_worker", task_id: "t_01JD00000000000000000000T1",
            attempts: 0, slot_held: false, payload: { reason: "stop" }, idem_key: "k", rearm_count: 0,
            spawn_intent_at: null, spawn_host: null, kill_requested: false,
          }],
        };
      }
      if (sql.includes("UPDATE outbox") && sql.includes("claim_token = $1")) {
        if (token === "") token = String(params[0] ?? "");
        return { rows: [{ id: OUTBOX }] };
      }
      if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
        return {
          rows: [{
            id: OUTBOX, goal_id: GOAL, task_id: "t_01JD00000000000000000000T1", kind: "stop_worker",
            state: "running", claim_token: token, attempts: 1, slot_held: false, spawn_intent_at: null,
            spawn_host: null, last_error: null, error_code: null, last_outcome: null,
            last_params_sha256: null, last_claim_token: null, idem_key: "k", payload: {},
            fingerprint: null, rearm_count: 0, fresh: true,
          }],
        };
      }
      if (sql.includes("UPDATE outbox") && sql.includes("state = 'done'")) return { rows: [{ id: OUTBOX }] };
      if (sql.includes("FROM artifact_refs")) return { rows: [{ ok: 1 }] };
      if (sql.includes("FROM host_heartbeats")) return { rows: [{ alive: 1 }] };
      return { rows: [] };
    },
  };
}

async function bindStore(root: string): Promise<Store> {
  const db = claimDb();
  const bindPostgres = await importOrFail<
    (store: Store, client: typeof db, config: unknown, hooks?: unknown, listen?: unknown, lane?: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  const lane = {
    async lease() {
      return { client: db, release: () => undefined };
    },
  };
  bindPostgres(store, db, { tenant_id: "default", data_dir: root, host_id: "host-a" }, undefined, undefined, lane);
  return store;
}

it("R29-02 a stalled sweep deletion never blocks claim, liveness, or empty complete", async () => {
  const root = dataDir("r29-02-sweep");
  const blobs = join(root, "blobs");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const orphan = dirNamed(root, ".pub-r29-sweep");
  age(orphan, 25 * HOUR);
  const store = await bindStore(root);
  const claimedFirst = await store.claimCommands(STOP_QUERY);
  expect(claimedFirst).toHaveLength(1);
  const token = claimedFirst[0]!.claim_token;
  process.env["C2_OFFLOOP_SWEEP_STALL_MS"] = "800";
  control.rmStallMs = 800;
  const start = performance.now();
  try {
    const sweep = disk.readAsync(staged.sha256);
    const tick = new Promise<number>((resolve) => {
      setTimeout(() => resolve(performance.now() - start), 40);
    });
    const claimAt: number[] = [];
    const claimDone: number[] = [];
    const aliveAt: number[] = [];
    const aliveDone: number[] = [];
    const completeAt: number[] = [];
    const completeDone: number[] = [];
    const claim = new Promise<Claimed[]>((resolve, reject) => {
      setTimeout(() => {
        claimAt.push(performance.now() - start);
        void store.claimCommands(STOP_QUERY).then((rows) => {
          claimDone.push(performance.now() - start);
          resolve(rows);
        }, reject);
      }, 60);
    });
    const alive = new Promise<boolean>((resolve, reject) => {
      setTimeout(() => {
        aliveAt.push(performance.now() - start);
        void store.schedulerAlive(10).then((ok) => {
          aliveDone.push(performance.now() - start);
          resolve(ok);
        }, reject);
      }, 70);
    });
    const complete = new Promise<{ ok: boolean }>((resolve, reject) => {
      setTimeout(() => {
        completeAt.push(performance.now() - start);
        void store.completeCommand(OUTBOX, token, []).then((result) => {
          completeDone.push(performance.now() - start);
          resolve(result);
        }, reject);
      }, 80);
    });
    const [claimed, isAlive, completed] = await Promise.all([claim, alive, complete]);
    expect(await tick, "the host event loop was blocked by the sweep deletion").toBeLessThan(300);
    expect(claimed).toHaveLength(1);
    expect(isAlive).toBe(true);
    expect(completed.ok).toBe(true);
    expect(await sweep).toEqual(BODY);
    expect(claimAt[0]!, "stop claim waited for the sweep deletion").toBeLessThan(300);
    expect(aliveAt[0]!, "scheduler liveness waited for the sweep deletion").toBeLessThan(300);
    expect(completeAt[0]!, "empty complete waited for the sweep deletion").toBeLessThan(300);
    expect(claimDone[0]! - claimAt[0]!, "stop claim was delayed by the sweep").toBeLessThan(100);
    expect(aliveDone[0]! - aliveAt[0]!, "scheduler liveness was delayed by the sweep").toBeLessThan(100);
    expect(completeDone[0]! - completeAt[0]!, "empty complete was delayed by the sweep").toBeLessThan(100);
  } finally {
    delete process.env["C2_OFFLOOP_SWEEP_STALL_MS"];
    control.rmStallMs = 0;
  }
  expect(existsSync(orphan), "the 24h-old orphan was not reclaimed").toBe(false);
}, 40_000);

it("R29-02 a 31-second entry is kept unless this host proved its pid dead or it is 24h old", async () => {
  const root = dataDir("r29-02-age");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const blobs = join(root, "blobs");
  const dirs = [".pub-old31", ".rd-old31", ".stg-old31"].map((name) => dirNamed(root, name));
  const bridge = join(blobs, ".br-old31");
  writeFileSync(bridge, "bridge");
  age(bridge, 31_000);
  const otherHost = join(blobs, ".tmp-host-b-999999-dead");
  writeFileSync(otherHost, "other");
  age(otherHost, 31_000);
  const liveLocal = join(blobs, `.tmp-host-a-${process.pid}-liveabc`);
  writeFileSync(liveLocal, "live");
  age(liveLocal, 31_000);
  const deadLocal = join(blobs, ".tmp-host-a-999999-dead1");
  writeFileSync(deadLocal, "dead");
  age(deadLocal, 31_000);

  expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
  for (const dir of dirs) expect(existsSync(dir), `31s ${dir} was deleted without a dead pid or 24h`).toBe(true);
  expect(existsSync(bridge), "31s .br-* was deleted").toBe(true);
  expect(existsSync(otherHost), "another host's 31s temp was deleted").toBe(true);
  expect(existsSync(liveLocal), "a live local process's 31s temp was deleted").toBe(true);
  expect(existsSync(deadLocal), "this host's 31s dead-pid temp was not reclaimed").toBe(false);

  age(liveLocal, 25 * HOUR);
  for (const dir of dirs) age(dir, 25 * HOUR);
  expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
  expect(existsSync(liveLocal), "a 25h temp was not reclaimed").toBe(false);
  expect(existsSync(dirs[2]!), "a 25h .stg-* was not reclaimed").toBe(false);
  expect(existsSync(dirs[0]!), "a 25h .pub-* was not reclaimed").toBe(false);
  expect(existsSync(dirs[1]!), "a 25h .rd-* was not reclaimed").toBe(false);
}, 40_000);
