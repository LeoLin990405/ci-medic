// A swapped data directory must not gain or lose a file.
// A short write and a day-old temp must not stay outside the byte ledger.
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const TEXT = "swap-body!!";
const DAY = 24 * 60 * 60 * 1000;

interface FsBinding {
  lstat: (...args: unknown[]) => unknown;
  writeBuffer: (...args: unknown[]) => unknown;
}

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string }>;
  read(sha: string): Uint8Array | null;
  stage(bytes: Uint8Array): { sha256: string };
  discard(sha: string): void;
}

interface Store {
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<unknown>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

const binding = ((process as { binding?: (name: string) => FsBinding }).binding)?.("fs");
if (binding === undefined) throw new Error("missing fs binding");
const fsBinding: FsBinding = binding;
const realLstat = fsBinding.lstat;
const realWrite = fsBinding.writeBuffer;

let short = false;
let watch = "";
let armed = false;
let swapped = false;
let parked = "";
let replacement = "";

fsBinding.lstat = (...args) => {
  const path = args[0];
  if (armed && !swapped && typeof path === "string" && resolve(path) === resolve(watch)) {
    armed = false;
    swapped = true;
    renameSync(watch, parked);
    renameSync(replacement, watch);
  }
  return realLstat.apply(fsBinding, args);
};

fsBinding.writeBuffer = (...args) => {
  if (!short) return realWrite.apply(fsBinding, args);
  // The synchronous write reports the short count and returns it. The
  // asynchronous one posts a request instead, so the short count has to reach
  // its completion or the caller's write loop never learns the write stopped.
  const request = args[args.length - 1] as { oncomplete?: (error: unknown, written: number, buffer: unknown) => void } | undefined;
  const oncomplete = request?.oncomplete;
  if (typeof oncomplete === "function") {
    const buffer = args[1];
    Promise.resolve().then(() => { oncomplete(null, 0, buffer); });
    return undefined;
  }
  return 0;
};

afterAll(() => {
  fsBinding.lstat = realLstat;
  fsBinding.writeBuffer = realWrite;
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function blobs(dir: string): void {
  mkdirSync(join(dir, "blobs"), { recursive: true, mode: 0o700 });
  chmodSync(join(dir, "blobs"), 0o700);
}

function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    let names: string[] = [];
    try {
      names = readdirSync(current);
    } catch {
      return;
    }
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

function locate(dev: number, ino: number, paths: readonly string[]): string {
  for (const path of paths) {
    try {
      const info = lstatSync(path);
      if (info.dev === dev && info.ino === ino) return path;
    } catch {
      // This path was renamed away.
    }
  }
  throw new Error("replacement directory disappeared");
}

function arm(dataDir: string, next: string, hold: string): void {
  watch = dataDir;
  replacement = next;
  parked = hold;
  swapped = false;
  armed = true;
}

async function openDisk(root: string, hooks?: { beforeBlobMutate?: () => void; afterBlobAnchorCheck?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeBlobMutate?: () => void; afterBlobAnchorCheck?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(root, "host-a", hooks);
}

async function openStore(root: string, hooks?: { beforeBlobMutate?: () => void }): Promise<{ store: Store; sql: string[] }> {
  const sql: string[] = [];
  const bindPostgres = await importOrFail<
    (store: Store, client: { query(sql: string): Promise<{ rows: Record<string, unknown>[] }> }, config: unknown, hooks?: { beforeBlobMutate?: () => void }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, {
    async query(text: string) {
      sql.push(text);
      return { rows: [{ sha256: sha256(TEXT), n: 0 }] };
    },
  }, { tenant_id: "default", data_dir: root, host_id: "host-a" }, hooks);
  return { store, sql };
}

it("R8-04 swapping data_dir between hold and the leaf does not change the replacement", async () => {
  const root = tmp("put-root");
  const next = tmp("put-next");
  const hold = tmp("put-hold");
  blobs(root);
  blobs(next);
  const prefix = sha256(TEXT).slice(0, 2);
  mkdirSync(join(next, "blobs", prefix), { recursive: true, mode: 0o700 });
  chmodSync(join(next, "blobs", prefix), 0o700);
  const before = filesOf(next);
  const mark = lstatSync(next);
  const disk = await openDisk(root, {
    beforeBlobMutate() {
      arm(root, next, hold);
    },
  });
  await expect(disk.put(new TextEncoder().encode(TEXT))).rejects.toMatchObject({ name: "StoreUnavailable" });
  expect(swapped).toBe(true);
  expect(filesOf(locate(mark.dev, mark.ino, [root, next, hold]))).toEqual(before);
});

it("R8-04 swapping data_dir during getArtifact does not change the replacement", async () => {
  const root = tmp("get-root");
  const next = tmp("get-next");
  const hold = tmp("get-hold");
  blobs(root);
  blobs(next);
  const body = new TextEncoder().encode(TEXT);
  const disk = await openDisk(root);
  await disk.put(body);
  const sha = sha256(TEXT);
  const prefix = sha.slice(0, 2);
  mkdirSync(join(next, "blobs", prefix), { recursive: true, mode: 0o700 });
  chmodSync(join(next, "blobs", prefix), 0o700);
  writeFileSync(join(next, "blobs", prefix, sha), "secret");
  const before = filesOf(next);
  const mark = lstatSync(next);
  const { store } = await openStore(root, {
    beforeBlobMutate() {
      arm(root, next, hold);
    },
  });
  await expect(store.getArtifact(GOAL, sha)).rejects.toMatchObject({ name: "StoreUnavailable" });
  expect(swapped).toBe(true);
  const landed = locate(mark.dev, mark.ino, [root, next, hold]);
  expect(filesOf(landed)).toEqual(before);
  expect(readFileSync(join(landed, "blobs", prefix, sha), "utf8")).toBe("secret");
});

it("R8-04 swapping data_dir during discard does not delete the replacement temp", async () => {
  const root = tmp("discard-root");
  const next = tmp("discard-next");
  const hold = tmp("discard-hold");
  blobs(root);
  blobs(next);
  const disk = await openDisk(root);
  const staged = disk.stage(new TextEncoder().encode(TEXT));
  const sha = staged.sha256;
  const prefix = sha.slice(0, 2);
  const leaf = readdirSync(join(root, "blobs", prefix)).find((name) => name.startsWith(".tmp-"));
  if (leaf === undefined) throw new Error("staged temp missing");
  mkdirSync(join(next, "blobs", prefix), { recursive: true, mode: 0o700 });
  chmodSync(join(next, "blobs", prefix), 0o700);
  writeFileSync(join(next, "blobs", prefix, leaf), "keep-me");
  const before = filesOf(next);
  const mark = lstatSync(next);
  arm(root, next, hold);
  disk.discard(sha);
  expect(swapped).toBe(true);
  const landed = locate(mark.dev, mark.ino, [root, next, hold]);
  expect(filesOf(landed)).toEqual(before);
  expect(readFileSync(join(landed, "blobs", prefix, leaf), "utf8")).toBe("keep-me");
});

it("R8-04 swapping data_dir during sweep does not delete the replacement temp", async () => {
  const root = tmp("sweep-root");
  const next = tmp("sweep-next");
  const hold = tmp("sweep-hold");
  const leaf = ".tmp-host-a-999999-deadbeef";
  blobs(root);
  blobs(next);
  mkdirSync(join(root, "blobs", "ab"), { recursive: true, mode: 0o700 });
  mkdirSync(join(next, "blobs", "ab"), { recursive: true, mode: 0o700 });
  chmodSync(join(root, "blobs", "ab"), 0o700);
  chmodSync(join(next, "blobs", "ab"), 0o700);
  writeFileSync(join(root, "blobs", "ab", leaf), "orig");
  writeFileSync(join(next, "blobs", "ab", leaf), "keep-me");
  const before = filesOf(next);
  const mark = lstatSync(next);
  arm(root, next, hold);
  const sweepBlobTemps = await importOrFail<(dataDir: string, hostId: string) => void>(
    "src/infra/store/postgres/disk.ts",
    "sweepBlobTemps",
  );
  expect(() => sweepBlobTemps(root, "host-a")).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(swapped).toBe(true);
  const landed = locate(mark.dev, mark.ino, [root, next, hold]);
  expect(filesOf(landed)).toEqual(before);
  expect(readFileSync(join(landed, "blobs", "ab", leaf), "utf8")).toBe("keep-me");
});

it("R8-04 repeated short writes leave no temp and do not charge the byte ledger", async () => {
  const root = tmp("short-root");
  blobs(root);
  const { store, sql } = await openStore(root);
  short = true;
  const previousShort = process.env["C2_OFFLOOP_SHORT"];
  process.env["C2_OFFLOOP_SHORT"] = "1";
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(store.putArtifact(GOAL, "ci_log", new TextEncoder().encode(TEXT))).rejects.toMatchObject({
        name: "StoreUnavailable",
      });
    }
  } finally {
    short = false;
    if (previousShort === undefined) delete process.env["C2_OFFLOOP_SHORT"];
    else process.env["C2_OFFLOOP_SHORT"] = previousShort;
  }
  expect(filesOf(root).some((entry) => entry.includes(".tmp-"))).toBe(false);
  expect(sql.some((text) => text.includes("blob_leases") || text.includes("byte_size"))).toBe(false);
});

it("R8-04 a temp older than 24h is swept even when its host is foreign", async () => {
  const root = tmp("aged-root");
  blobs(root);
  mkdirSync(join(root, "blobs", "ab"), { recursive: true, mode: 0o700 });
  chmodSync(join(root, "blobs", "ab"), 0o700);
  const stale = join(root, "blobs", "ab", ".tmp-foreign-1-abcdef");
  const fresh = join(root, "blobs", "ab", ".tmp-foreign-1-fresh1");
  writeFileSync(stale, "old");
  writeFileSync(fresh, "new");
  const aged = new Date(Date.now() - DAY - 60_000);
  utimesSync(stale, aged, aged);
  const sweepBlobTemps = await importOrFail<(dataDir: string, hostId: string) => void>(
    "src/infra/store/postgres/disk.ts",
    "sweepBlobTemps",
  );
  sweepBlobTemps(root, "host-a");
  expect(filesOf(root).some((entry) => entry.startsWith("blobs/ab/.tmp-foreign-1-abcdef"))).toBe(false);
  expect(filesOf(root).some((entry) => entry.startsWith("blobs/ab/.tmp-foreign-1-fresh1"))).toBe(true);
});
