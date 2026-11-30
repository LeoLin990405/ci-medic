// R25-03: interrupted first-init must recover; losing both the lock leaf and
// the anchor while a holder is live must not let a second process create a
// fresh lock on an already-initialized volume.
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r25-03-body");

const HOOK = [
  'import { registerHooks } from "node:module";',
  "registerHooks({",
  "  resolve(specifier, context, nextResolve) {",
  "    if ((specifier.startsWith(\"./\") || specifier.startsWith(\"../\")) && specifier.endsWith(\".js\")) {",
  "      return nextResolve(specifier.slice(0, -3) + \".ts\", context);",
  "    }",
  "    return nextResolve(specifier, context);",
  "  },",
  "});",
  "",
].join("\n");

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
}

async function openDisk(dir: string, hooks?: { beforeFinalInstall?: () => Promise<void> }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeFinalInstall?: () => Promise<void> }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a", hooks);
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function secondInstance(dir: string, data: string): Promise<{ ok: boolean; name?: string }> {
  const hook = join(dir, "hook.mjs");
  const worker = join(dir, "worker.mjs");
  const disk = pathToFileURL(repoPath("src/infra/store/postgres/disk.ts")).href;
  writeFileSync(hook, HOOK);
  writeFileSync(worker, [
    `const { DiskArtifacts } = await import(${JSON.stringify(disk)});`,
    "const disk = new DiskArtifacts(process.argv[2], \"host-b\");",
    "try {",
    "  const staged = await disk.stageAsync(Buffer.from(\"r25-03-other\"));",
    "  await disk.publishAsync(staged.sha256);",
    "  process.send({ ok: true }, () => process.exit(0));",
    "} catch (error) {",
    "  process.send({ ok: false, name: error instanceof Error ? error.name : \"Error\" }, () => process.exit(0));",
    "}",
    "",
  ].join("\n"));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", hook, worker, data], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (result: { ok: boolean; name?: string } | Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish({ ok: false, name: "timeout" });
    }, 4_000);
    child.on("message", (message: { ok?: boolean; name?: string }) => {
      finish({ ok: message.ok === true, name: message.name });
    });
    child.on("exit", (code) => {
      finish(new Error(`second instance exited ${code} before reporting`));
    });
  });
}

it("R25-03 a crash mid-first-init recovers on the next open", async () => {
  const dir = dataDir("r25-03-recover");
  const blobs = join(dir, "blobs");
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  chmodSync(blobs, 0o700);
  // Simulate: lock file created, identity never committed, anchor never written.
  const lockPath = join(blobs, ".blob-fs.lock");
  const fd = openSync(lockPath, "w", 0o600);
  closeSync(fd);
  expect(existsSync(join(blobs, ".c2-lock-root"))).toBe(false);
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  expect(existsSync(join(blobs, staged.sha256.slice(0, 2), staged.sha256))).toBe(true);
}, 20_000);

it("R25-03 losing lock leaf and anchor while held fails closed for a second process", async () => {
  const dir = dataDir("r25-03-dual");
  let releaseHold = (): void => {};
  let holding = false;
  let arm = false;
  const first = await openDisk(dir, {
    beforeFinalInstall() {
      if (!arm) return;
      holding = true;
      return new Promise<void>((resolve) => { releaseHold = resolve; });
    },
  });
  // Publish once so the parent-dir volume marker is written (R25-03).
  const warm = await first.stageAsync(BODY);
  await first.publishAsync(warm.sha256);
  arm = true;
  const staged = await first.stageAsync(new TextEncoder().encode("r25-03-second"));
  const pending = first.publishAsync(staged.sha256);
  const deadline = Date.now() + 5_000;
  while (!holding) {
    if (Date.now() >= deadline) throw new Error("first instance did not reach the lock hold");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const blobs = join(dir, "blobs");
  const lockPath = join(blobs, ".blob-fs.lock");
  const anchorPath = join(blobs, ".c2-lock-root");
  const heldInode = lstatSync(lockPath).ino;
  const heldAside = join(blobs, ".blob-fs.lock.held");
  renameSync(lockPath, heldAside);
  if (existsSync(anchorPath)) rmSync(anchorPath);
  try {
    const outcome = await secondInstance(dir, dir);
    expect(outcome.ok, "instance 2 acquired a lock after both names were removed").toBe(false);
    expect(outcome.name).toBe("StoreUnavailable");
    expect(holding, "instance 1 dropped the lock before instance 2 was excluded").toBe(true);
    expect(lstatSync(heldAside).ino, "the opened lock inode changed").toBe(heldInode);
    expect(existsSync(lockPath), "instance 2 created a second lock file").toBe(false);
  } finally {
    releaseHold();
    await Promise.allSettled([pending]);
  }
}, 20_000);
