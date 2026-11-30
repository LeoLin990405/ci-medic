// R28-01: the artifact read path must never move the host process cwd. The
// directory pin, the relative basename check, and the hard link into a private
// helper-owned 0700 directory run in the isolated anchored-io child. The host
// opens the private path with ordinary async node:fs, so r19-04 fault
// injection still applies, and unlinks it afterwards.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000B1";
const BODY = new TextEncoder().encode("r28-01-host-cwd-body");
const OTHER = new TextEncoder().encode("r28-01-other-body");
const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };

interface PinHooks {
  beforeReadSyscall?: () => void | Promise<void>;
}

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
  getArtifact(goalId: string, sha: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claimed[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly unknown[]): Promise<{ ok: boolean; reason?: string }>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string, hooks?: PinHooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string, hooks?: PinHooks) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a", hooks as never);
}

function gate(): { entered: Promise<void>; wait: () => Promise<void>; open: () => void } {
  let mark = (): void => undefined;
  let release = (): void => undefined;
  const entered = new Promise<void>((resolve) => { mark = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { entered, wait: () => { mark(); return held; }, open: () => { release(); } };
}

function installChdirClock(ms: number): { calls: () => number; restore: () => void } {
  const real = process.chdir.bind(process);
  let calls = 0;
  const spy = vi.spyOn(process, "chdir").mockImplementation(((path: string) => {
    calls += 1;
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // A slow volume: the synchronous chdir blocks the shared event loop.
    }
    return real(path);
  }) as typeof process.chdir);
  return { calls: () => calls, restore: () => spy.mockRestore() };
}

it("R28-01 a stalled read never changes process.cwd()", async () => {
  const dir = dataDir("r28-01-cwd");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const starting = process.cwd();
  const hold = gate();
  let arm = false;
  const readDisk = await openDisk(dir, {
    async beforeReadSyscall() {
      if (!arm) return;
      await hold.wait();
    },
  });
  arm = true;
  const clock = installChdirClock(25);
  let pending: Promise<Uint8Array | null> | undefined;
  try {
    pending = readDisk.readAsync(staged.sha256);
    await hold.entered;
    expect(process.cwd(), "host cwd moved during a stalled read").toBe(starting);
    expect(clock.calls(), "host process.chdir was called on the read path").toBe(0);
    hold.open();
    expect(await pending).toEqual(BODY);
    expect(process.cwd()).toBe(starting);
    expect(clock.calls()).toBe(0);
  } finally {
    hold.open();
    await pending?.catch(() => undefined);
    clock.restore();
    process.chdir(starting);
  }
}, 20_000);

it("R28-01 a second relative-dir instance resolves its own directory during a stalled read", async () => {
  const base = dataDir("r28-01-relative");
  const dirA = join(base, "a");
  const dirB = join(base, "b");
  mkdirSync(dirA, { recursive: true, mode: 0o700 });
  mkdirSync(dirB, { recursive: true, mode: 0o700 });
  chmodSync(dirA, 0o700);
  chmodSync(dirB, 0o700);
  const starting = process.cwd();
  process.chdir(base);
  const effective = process.cwd();
  const hold = gate();
  let pending: Promise<Uint8Array | null> | undefined;
  try {
    const diskA = await openDisk("a");
    const diskB = await openDisk("b");
    const stagedA = await diskA.stageAsync(BODY);
    await diskA.publishAsync(stagedA.sha256);
    const stagedB = await diskB.stageAsync(OTHER);
    await diskB.publishAsync(stagedB.sha256);
    let arm = false;
    const stalled = await openDisk("a", {
      async beforeReadSyscall() {
        if (!arm) return;
        await hold.wait();
      },
    });
    arm = true;
    pending = stalled.readAsync(stagedA.sha256);
    await hold.entered;
    // A concurrent instance configured with its own relative data_dir must not
    // resolve against the first reader's blob prefix.
    expect(await diskB.readAsync(stagedB.sha256)).toEqual(OTHER);
    expect(await diskB.readAsync(stagedA.sha256)).toBeNull();
    expect(process.cwd()).toBe(effective);
    hold.open();
    expect(await pending).toEqual(BODY);
    expect(process.cwd()).toBe(effective);
  } finally {
    hold.open();
    await pending?.catch(() => undefined);
    process.chdir(starting);
  }
}, 20_000);

function claimDb(): {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  on(): void;
  end(): Promise<void>;
  token(): string;
} {
  let token = "";
  return {
    token: () => token,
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
        token = String(params[0] ?? "");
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
      return { rows: [] };
    },
  };
}

it("R28-01 stop-lane claim and empty complete stay under 100ms while a read is stalled", async () => {
  const dir = dataDir("r28-01-stop");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const hold = gate();
  let arm = false;
  const db = claimDb();
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: typeof db,
      config: unknown,
      hooks?: { beforeReadSyscall?: () => void | Promise<void> },
      listen?: unknown,
      lane?: { lease?: () => Promise<{ client: typeof db; release: () => void }> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  const lane = {
    async lease() {
      return { client: db, release: () => undefined };
    },
  };
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, {
    async beforeReadSyscall() {
      if (!arm) return;
      await hold.wait();
    },
  }, undefined, lane);
  arm = true;
  const clock = installChdirClock(25);
  let pending: Promise<Uint8Array | null> | undefined;
  try {
    pending = store.getArtifact(GOAL, staged.sha256);
    await hold.entered;
    const claimStart = performance.now();
    const claimed = await store.claimCommands(STOP_QUERY);
    const claimMs = performance.now() - claimStart;
    expect(claimed).toHaveLength(1);
    const token = claimed[0]!.claim_token;
    const completeStart = performance.now();
    const completed = await store.completeCommand(OUTBOX, token, []);
    const completeMs = performance.now() - completeStart;
    expect(completed.ok).toBe(true);
    expect(claimMs, "claim stalled behind a blocked read").toBeLessThan(100);
    expect(completeMs, "empty complete stalled behind a blocked read").toBeLessThan(100);
    expect(clock.calls(), "host chdir on the stalled read path").toBe(0);
    hold.open();
    expect(await pending).toEqual(BODY);
  } finally {
    hold.open();
    await pending?.catch(() => undefined);
    clock.restore();
  }
}, 20_000);
