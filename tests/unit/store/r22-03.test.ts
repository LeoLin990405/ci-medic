// R22-03: the blob lock is the inode that SQLite opens, not whichever name
// `.blob-fs.lock` points at afterwards. An unexpected lstat error is not
// "missing", and two processes cannot hold different files under that name.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r22-03-body");

const control = vi.hoisted(() => ({
  failLock: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("node:fs");
  return {
    ...actual,
    lstatSync: ((path: Parameters<typeof actual.lstatSync>[0]) => {
      if (control.failLock && String(path).endsWith(".blob-fs.lock")) {
        const error = new Error(`EIO: lstat failed, lstat '${String(path)}'`) as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
      return actual.lstatSync(path);
    }) as typeof actual.lstatSync,
    lstat: ((...args: Parameters<typeof actual.lstat>) => {
      const path = args[0];
      const callback = args[args.length - 1];
      if (control.failLock && String(path).endsWith(".blob-fs.lock") && typeof callback === "function") {
        const error = new Error(`EIO: lstat failed, lstat '${String(path)}'`) as NodeJS.ErrnoException;
        error.code = "EIO";
        callback(error);
        return;
      }
      return actual.lstat(...args);
    }) as typeof actual.lstat,
  };
});

const PUBLISH = [
  "function publish(path, text) {",
  "  const tmp = path + \".tmp\";",
  "  fs.writeFileSync(tmp, text);",
  "  fs.renameSync(tmp, path);",
  "}",
].join("\n");

const HOLD = [
  'const fs = require("node:fs");',
  'const { DatabaseSync } = require("node:sqlite");',
  PUBLISH,
  "try {",
  "  const db = new DatabaseSync(process.argv[1]);",
  '  db.exec("PRAGMA busy_timeout = 500");',
  '  db.exec("BEGIN IMMEDIATE");',
  '  publish(process.argv[2], "held");',
  "  setInterval(() => {}, 1000);",
  "} catch (error) {",
  '  publish(process.argv[2], "busy " + String(error));',
  "}",
].join("\n");

const PROBE = [
  'const fs = require("node:fs");',
  'const { DatabaseSync } = require("node:sqlite");',
  PUBLISH,
  "try {",
  "  const db = new DatabaseSync(process.argv[1]);",
  '  db.exec("PRAGMA busy_timeout = 400");',
  '  db.exec("BEGIN IMMEDIATE");',
  "  db.close();",
  '  publish(process.argv[2], "got");',
  "} catch (error) {",
  '  publish(process.argv[2], "busy");',
  "}",
].join("\n");

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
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

function sqlite(source: string, database: string, result: string): ChildProcess {
  return spawn(process.execPath, ["-e", source, database, result], {
    execArgv: [],
    stdio: "ignore",
  });
}

async function waitResult(path: string, child?: ChildProcess): Promise<string> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    try {
      const text = readFileSync(path, "utf8");
      if (text.length > 0) return text;
    } catch {
      // The helper has not renamed its result into place yet.
    }
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      try {
        const text = readFileSync(path, "utf8");
        if (text.length > 0) return text;
      } catch {
        // The helper exited without a result file.
      }
      throw new Error(`sqlite helper exited ${child.exitCode} with no result at ${path}`);
    }
    if (Date.now() >= deadline) throw new Error(`sqlite helper left no result at ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it("R22-03 an unexpected lock-leaf lstat error is not treated as a missing lock", async () => {
  const dir = dataDir("r22-03-eio");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  control.failLock = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256);
  } catch (error) {
    thrown = error;
  } finally {
    control.failLock = false;
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect((thrown as { cause?: { code?: string } } | undefined)?.cause === undefined
    || (thrown as { cause?: { code?: string } }).cause?.code === "EIO").toBe(true);
});

it("R22-03 a lock-leaf swap does not let a second process hold a different lock file", async () => {
  const dir = dataDir("r22-03-swap");
  const blobs = join(dir, "blobs");
  let swapped = false;
  const disk = await openDisk(dir, {
    beforeBlobLockOpen() {
      if (swapped) return;
      const lock = join(blobs, ".blob-fs.lock");
      try {
        lstatSync(lock);
      } catch {
        return;
      }
      swapped = true;
      renameSync(lock, join(blobs, ".blob-fs.lock.held"));
      writeFileSync(lock, "");
    },
  });
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const heldPath = join(blobs, ".blob-fs.lock.held");
  const holderResult = join(dir, "holder-result");
  const holder = sqlite(HOLD, join(blobs, ".blob-fs.lock"), holderResult);
  try {
    expect(await waitResult(holderResult, holder)).toBe("held");
    const again = await disk.stageAsync(BODY);
    let thrown: unknown;
    try {
      await disk.publishAsync(again.sha256);
    } catch (error) {
      thrown = error;
    }
    expect(swapped, "the lock leaf was not replaced").toBe(true);
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    const asideResult = join(dir, "aside-result");
    const freshResult = join(dir, "fresh-result");
    const aside = sqlite(PROBE, heldPath, asideResult);
    const fresh = sqlite(PROBE, join(blobs, ".blob-fs.lock"), freshResult);
    try {
      expect(await waitResult(asideResult, aside), "the original holder lost its lock").toBe("busy");
      expect(await waitResult(freshResult, fresh), "a second lock file was held").toBe("got");
    } finally {
      aside.kill();
      fresh.kill();
    }
  } finally {
    holder.kill();
  }
}, 20_000);
