// A short or truncated blob write must not replace a verified file.
// Creating blobs/ and the digest prefix must not chmod a path.
import { createHash } from "node:crypto";
import { chmodSync, fstatSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const TEXT = "verified-blob-body";

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  stage(bytes: Uint8Array): { sha256: string; bytes: number };
  publish(sha: string): Promise<void>;
  read(sha: string): Uint8Array | null;
}

interface FsBinding {
  writeBuffer: (...args: unknown[]) => unknown;
  mkdir: (...args: unknown[]) => unknown;
  chmod: (...args: unknown[]) => unknown;
  fchmod: (...args: unknown[]) => unknown;
  fsync: (...args: unknown[]) => unknown;
}

type Mode = "off" | "short" | "count" | "fsync" | "swap";

const binding = ((process as { binding?: (name: string) => FsBinding }).binding)?.("fs");
if (binding === undefined) throw new Error("missing fs binding");
const fsBinding: FsBinding = binding;
const realWrite = fsBinding.writeBuffer;
const realMkdir = fsBinding.mkdir;
const realChmod = fsBinding.chmod;
const realFchmod = fsBinding.fchmod;
const realFsync = fsBinding.fsync;

let mode: Mode = "off";
let shorts = 0;
let chmodCount = 0;
let fchmodCount = 0;
let parentSyncs = 0;
let prefixMade = false;
let blobsIno = -1;
let blobsDev = -1;
let swapped = false;
let swapBlobs = "";
let swapOutside = "";

fsBinding.writeBuffer = (...args) => {
  if (mode !== "short") return realWrite.apply(fsBinding, args);
  const length = args[3];
  if (typeof length === "number" && length > 1 && shorts === 0) {
    shorts += 1;
    args[3] = 1;
    return realWrite.apply(fsBinding, args);
  }
  if (shorts > 0) return 0;
  return realWrite.apply(fsBinding, args);
};

fsBinding.mkdir = (...args) => {
  const created = realMkdir.apply(fsBinding, args);
  const path = args[0];
  if (typeof path === "string" && /[0-9a-f]{2}$/.test(path)) prefixMade = true;
  if (mode === "swap" && !swapped && typeof path === "string" && /[0-9a-f]{2}$/.test(path)) {
    swapped = true;
    renameSync(swapBlobs, `${swapBlobs}.held`);
    symlinkSync(swapOutside, swapBlobs);
  }
  return created;
};

fsBinding.chmod = (...args) => {
  if (mode === "count" || mode === "swap" || mode === "fsync") chmodCount += 1;
  return realChmod.apply(fsBinding, args);
};

fsBinding.fchmod = (...args) => {
  if (mode === "count") fchmodCount += 1;
  return realFchmod.apply(fsBinding, args);
};

fsBinding.fsync = (...args) => {
  if (mode === "fsync" && prefixMade) {
    const fd = args[0];
    if (typeof fd === "number") {
      try {
        const info = fstatSync(fd);
        if (info.dev === blobsDev && info.ino === blobsIno) parentSyncs += 1;
      } catch {
        // The fd can close before the stat. That sync does not count.
      }
    }
  }
  return realFsync.apply(fsBinding, args);
};

function reset(): void {
  mode = "off";
  shorts = 0;
  chmodCount = 0;
  fchmodCount = 0;
  parentSyncs = 0;
  prefixMade = false;
  swapped = false;
}

afterEach(reset);
afterAll(() => {
  fsBinding.writeBuffer = realWrite;
  fsBinding.mkdir = realMkdir;
  fsBinding.chmod = realChmod;
  fsBinding.fchmod = realFchmod;
  fsBinding.fsync = realFsync;
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function open(root: string, hooks?: { beforeArtifactRename?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (root: string, hostId?: string, hooks?: { beforeArtifactRename?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(root, "host-a", hooks);
}

function blobPath(root: string, sha: string): string {
  return join(root, "blobs", sha.slice(0, 2), sha);
}

it("R7 a short write is refused and the verified blob stays readable", async () => {
  const root = tmp("short");
  const disk = await open(root);
  const bytes = new TextEncoder().encode(TEXT);
  const sha = sha256(TEXT);
  await disk.put(bytes);
  const file = blobPath(root, sha);
  const before = lstatSync(file);
  mode = "short";
  await expect(Promise.resolve().then(() => disk.stage(bytes))).rejects.toMatchObject({ name: "StoreUnavailable" });
  const after = lstatSync(file);
  expect(after.dev).toBe(before.dev);
  expect(after.ino).toBe(before.ino);
  expect(readFileSync(file, "utf8")).toBe(TEXT);
  expect(disk.read(sha)).toEqual(bytes);
});

// R13-04 always renameSync on a matching digest, so a republish is a new generation.
it("R7 publishing the same bytes installs a new blob inode", async () => {
  const root = tmp("inode");
  const disk = await open(root);
  const bytes = new TextEncoder().encode(TEXT);
  const sha = sha256(TEXT);
  await disk.put(bytes);
  const file = blobPath(root, sha);
  const before = lstatSync(file);
  disk.stage(bytes);
  await disk.publish(sha);
  const after = lstatSync(file);
  expect(after.dev).toBe(before.dev);
  expect(after.ino).not.toBe(before.ino);
  expect(readFileSync(file, "utf8")).toBe(TEXT);
  expect(readdirSync(join(root, "blobs", sha.slice(0, 2))).some((name) => name.startsWith(".tmp-"))).toBe(false);
});

it("R7 a truncated temp does not replace a verified blob", async () => {
  const root = tmp("trunc");
  const disk = await open(root, {
    beforeArtifactRename() {
      const dir = join(root, "blobs", sha256(TEXT).slice(0, 2));
      for (const name of readdirSync(dir)) {
        if (name.startsWith(".tmp-")) writeFileSync(join(dir, name), "x");
      }
    },
  });
  const bytes = new TextEncoder().encode(TEXT);
  const sha = sha256(TEXT);
  await disk.put(bytes);
  const file = blobPath(root, sha);
  const before = lstatSync(file);
  disk.stage(bytes);
  try {
    await disk.publish(sha);
  } catch {
    // A refused partial publish still has to leave the verified file in place.
  }
  const after = lstatSync(file);
  expect(after.dev).toBe(before.dev);
  expect(after.ino).toBe(before.ino);
  expect(readFileSync(file, "utf8")).toBe(TEXT);
  expect(disk.read(sha)).toEqual(bytes);
});

it("R7 a new blob directory is mode 0700 without a path chmod", async () => {
  const root = tmp("mode");
  const disk = await open(root);
  const bytes = new TextEncoder().encode(TEXT);
  const sha = sha256(TEXT);
  mode = "count";
  await disk.put(bytes);
  expect(chmodCount).toBe(0);
  expect(fchmodCount).toBeGreaterThan(0);
  expect(lstatSync(join(root, "blobs")).mode & 0o777).toBe(0o700);
  expect(lstatSync(join(root, "blobs", sha.slice(0, 2))).mode & 0o777).toBe(0o700);
  expect(disk.read(sha)).toEqual(bytes);
});

it("R7 creating a prefix fsyncs the parent directory", async () => {
  const root = tmp("fsync");
  mkdirSync(join(root, "blobs"), { mode: 0o700 });
  chmodSync(join(root, "blobs"), 0o700);
  const info = lstatSync(join(root, "blobs"));
  blobsDev = info.dev;
  blobsIno = info.ino;
  const disk = await open(root);
  mode = "fsync";
  await disk.put(new TextEncoder().encode(TEXT));
  expect(parentSyncs).toBeGreaterThan(0);
});

it("R7 a swapped parent during prefix create does not chmod an outside directory", async () => {
  const root = tmp("swap");
  const outside = tmp("swap-out");
  const sha = sha256(TEXT);
  const leaf = sha.slice(0, 2);
  mkdirSync(join(root, "blobs"), { mode: 0o700 });
  chmodSync(join(root, "blobs"), 0o700);
  mkdirSync(join(outside, leaf), { mode: 0o755 });
  chmodSync(join(outside, leaf), 0o755);
  swapBlobs = join(root, "blobs");
  swapOutside = outside;
  const disk = await open(root);
  mode = "swap";
  let error: unknown;
  try {
    await disk.put(new TextEncoder().encode(TEXT));
  } catch (caught) {
    error = caught;
  }
  expect(lstatSync(join(outside, leaf)).mode & 0o777).toBe(0o755);
  expect(readdirSync(join(outside, leaf)).some((name) => name === sha)).toBe(false);
  expect(error).toBeTruthy();
});
