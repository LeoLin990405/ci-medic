// R21-02: the SQLite lock open must be bound to the directory inode captured
// before it, and acquire, the pre-read directory fsync, the read, and release
// must share one 10s budget. A hang in the lock helper or in that fsync has to
// reject and leave the next operation able to run.
import { chmodSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r21-02-body");

const control = vi.hoisted(() => {
  const box = {
    hangFsync: false,
    releaseHungFsync: (): void => undefined,
    reset(): void {
      box.hangFsync = false;
      box.releaseHungFsync = () => undefined;
    },
  };
  box.reset();
  return box;
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const fsyncImpl = actual["fsync"] as (fd: number, cb: (error: NodeJS.ErrnoException | null) => void) => void;
  return {
    ...actual,
    fsync: (fd: number, cb: (error: NodeJS.ErrnoException | null) => void) => {
      if (control.hangFsync) {
        control.hangFsync = false;
        control.releaseHungFsync = () => { fsyncImpl(fd, cb); };
        return;
      }
      fsyncImpl(fd, cb);
    },
  };
});

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string, hooks?: { beforeBlobLockOpen?: () => void }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeBlobLockOpen?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

it("R21-02 a parent swap after the pin and before the sqlite open writes nothing outside the verified directory", async () => {
  const dataRoot = dataDir("r21-02-swap");
  const blobs = join(dataRoot, "blobs");
  const decoy = join(dataRoot, "decoy");
  mkdirSync(blobs, { mode: 0o700 });
  mkdirSync(decoy, { mode: 0o700 });
  chmodSync(blobs, 0o700);
  chmodSync(decoy, 0o700);
  let swapped = false;
  const disk = await openDisk(dataRoot, {
    // The pin has already recorded the blobs inode. Swapping the path now must
    // not let the lock helper create .blob-fs.lock in the directory that took
    // its place.
    beforeBlobLockOpen() {
      if (swapped) return;
      swapped = true;
      renameSync(blobs, join(dataRoot, "blobs-orig"));
      renameSync(decoy, blobs);
    },
  });
  const staged = await disk.stageAsync(BODY);
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(swapped, "lock open ran without the post-pin hook").toBe(true);
  expect(readdirSync(blobs)).not.toContain(".blob-fs.lock");
  expect(existsOrig(dataRoot)).toBe(true);
}, 20_000);

function existsOrig(dataRoot: string): boolean {
  try {
    readdirSync(join(dataRoot, "blobs-orig"));
    return true;
  } catch {
    return false;
  }
}

it("R21-02 a hung lock helper is reaped inside the 10s budget and the next publish proceeds", async () => {
  const dir = dataDir("r21-02-hang");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  process.env["C2_OFFLOOP_HANG"] = "1";
  const started = performance.now();
  const pending = disk.publishAsync(staged.sha256).then(() => "ok" as const, (error: unknown) => error);
  try {
    const outcome = await Promise.race([
      pending,
      sleep(12_000).then(() => "timeout" as const),
    ]);
    const elapsed = performance.now() - started;
    expect((outcome as { name?: string }).name).toBe("StoreUnavailable");
    expect(elapsed).toBeGreaterThanOrEqual(9_000);
    expect(elapsed).toBeLessThan(12_000);
    delete process.env["C2_OFFLOOP_HANG"];
    await disk.publishAsync(staged.sha256);
    expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
  } finally {
    delete process.env["C2_OFFLOOP_HANG"];
  }
}, 20_000);

it("R21-02 a hung pre-read directory fsync rejects inside the 10s budget and the next read proceeds", async () => {
  const dir = dataDir("r21-02-fsync");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  control.hangFsync = true;
  const started = performance.now();
  const pending = disk.readAsync(staged.sha256).then((bytes) => bytes, (error: unknown) => error);
  try {
    const outcome = await Promise.race([
      pending,
      sleep(12_000).then(() => "timeout" as const),
    ]);
    const elapsed = performance.now() - started;
    expect((outcome as { name?: string }).name).toBe("StoreUnavailable");
    expect(elapsed).toBeGreaterThanOrEqual(9_000);
    expect(elapsed).toBeLessThan(12_000);
    control.hangFsync = false;
    expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
  } finally {
    control.releaseHungFsync();
    control.reset();
  }
}, 20_000);
