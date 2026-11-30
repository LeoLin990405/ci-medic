// R24-03: once a data root has initialized its lock, deleting the lock leaf
// must not let a second process create and hold a new lock inode.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r24-03-body");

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
    "  const staged = await disk.stageAsync(Buffer.from(\"r24-03-other\"));",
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

it("R24-03 a second process cannot lock a root whose lock leaf was removed", async () => {
  const dir = dataDir("r24-03-missing");
  const blobs = join(dir, "blobs");
  let releaseHold = (): void => {};
  let holding = false;
  const first = await openDisk(dir, {
    beforeFinalInstall() {
      holding = true;
      return new Promise<void>((resolve) => { releaseHold = resolve; });
    },
  });
  const staged = await first.stageAsync(BODY);
  const pending = first.publishAsync(staged.sha256);
  const deadline = Date.now() + 5_000;
  while (!holding) {
    if (Date.now() >= deadline) throw new Error("first instance did not reach the lock hold");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const lockPath = join(blobs, ".blob-fs.lock");
  const heldInode = lstatSync(lockPath).ino;
  const heldAside = join(blobs, ".blob-fs.lock.held");
  renameSync(lockPath, heldAside);
  try {
    const outcome = await secondInstance(dir, dir);
    expect(outcome.ok, "instance 2 acquired a lock after the leaf was removed").toBe(false);
    expect(outcome.name).toBe("StoreUnavailable");
    expect(holding, "instance 1 dropped the lock before instance 2 was excluded").toBe(true);
    expect(lstatSync(heldAside).ino, "the opened lock inode changed").toBe(heldInode);
    expect(existsSync(lockPath), "instance 2 created a second lock file").toBe(false);
  } finally {
    releaseHold();
    await Promise.allSettled([pending]);
  }
}, 20_000);
