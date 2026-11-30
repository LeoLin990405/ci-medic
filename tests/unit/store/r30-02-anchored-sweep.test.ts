// R30-02: the 24h age check and the recursive removal must bind to one opened
// directory inode. Swapping the named directory for a young one after the name
// lookup, or inserting a symlink while the tree is walked, must not delete the
// young directory or anything outside the blob root.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r30-02-body");
const HOUR = 60 * 60 * 1000;

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

it("R30-02 swapping an old .pub-* for a young directory after the name lookup preserves the young tree", async () => {
  const root = dataDir("r30-02-young");
  const blobs = join(root, "blobs");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const oldName = ".pub-r30young";
  const oldDir = join(blobs, oldName);
  mkdirSync(oldDir, { mode: 0o700 });
  writeFileSync(join(oldDir, "sentinel"), "old", { mode: 0o600 });
  age(oldDir, 25 * HOUR);
  age(join(oldDir, "sentinel"), 25 * HOUR);
  process.env["C2_OFFLOOP_SWEEP_STALL_MS"] = "600";
  try {
    const reading = disk.readAsync(staged.sha256);
    await sleep(200);
    // The sweep has already looked up and opened the old directory. Replace the
    // name with a young directory before the recursive removal starts.
    renameSync(oldDir, join(blobs, `${oldName}.old`));
    mkdirSync(oldDir, { mode: 0o700 });
    writeFileSync(join(oldDir, "sentinel-young"), "young", { mode: 0o600 });
    expect(await reading).toEqual(BODY);
  } finally {
    delete process.env["C2_OFFLOOP_SWEEP_STALL_MS"];
  }
  expect(existsSync(join(blobs, oldName)), "the young replacement directory was deleted by the old age decision").toBe(true);
  expect(readFileSync(join(blobs, oldName, "sentinel-young"), "utf8")).toBe("young");
}, 30_000);

it("R30-02 an intermediate symlink inserted during the sweep leaves its target untouched", async () => {
  const root = dataDir("r30-02-symlink");
  const blobs = join(root, "blobs");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o755 });
  writeFileSync(join(outside, "sentinel"), "secret", { mode: 0o644 });
  writeFileSync(join(outside, "target"), "keep", { mode: 0o644 });
  const oldDir = join(blobs, ".pub-r30link");
  mkdirSync(join(oldDir, "inner"), { recursive: true, mode: 0o700 });
  writeFileSync(join(oldDir, "inner", "leaf"), "old", { mode: 0o600 });
  age(join(oldDir, "inner", "leaf"), 25 * HOUR);
  age(join(oldDir, "inner"), 25 * HOUR);
  age(oldDir, 25 * HOUR);
  process.env["C2_OFFLOOP_SWEEP_STALL_MS"] = "600";
  try {
    const reading = disk.readAsync(staged.sha256);
    await sleep(200);
    renameSync(join(oldDir, "inner"), join(oldDir, "inner.real"));
    symlinkSync(outside, join(oldDir, "inner"));
    expect(await reading).toEqual(BODY);
  } finally {
    delete process.env["C2_OFFLOOP_SWEEP_STALL_MS"];
  }
  expect(readFileSync(join(outside, "sentinel"), "utf8")).toBe("secret");
  expect(readFileSync(join(outside, "target"), "utf8")).toBe("keep");
  expect(existsSync(join(outside, "sentinel")), "the sweep followed the inserted symlink").toBe(true);
}, 30_000);
