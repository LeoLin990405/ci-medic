// R14-02: put() always installs a fresh inode (no reuse short-circuit) and the
// rename/unlink critical sections hold a kernel-released cross-process POSIX
// lock, so a publisher cannot race a GC unlink between its lstat and unlink.
// The GC interleaving is proven in-process through the afterGenerationCheck
// hook and across two separate OS child processes sharing one dataDir.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Generation {
  dev: number;
  ino: number;
}

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  read(sha: string): Uint8Array | null;
  inspectGeneration(sha: string): Generation | null;
  removeGeneration(sha: string, candidate: Generation | null): void;
  rotateGeneration(sha: string): void;
}

interface DiskHooks {
  afterGenerationCheck?: () => void;
}

type DiskCtor = new (root: string, hostId?: string, hooks?: DiskHooks) => Disk;

async function open(root: string, hooks?: DiskHooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<DiskCtor>("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(root, "host-a", hooks);
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function blobPath(root: string, sha: string): string {
  return join(root, "blobs", sha.slice(0, 2), sha);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

const HOLD_SCRIPT = `
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
const [lockPath, heldMarker, ms] = process.argv.slice(1);
const db = new DatabaseSync(lockPath);
db.exec("PRAGMA busy_timeout = 10000");
db.exec("BEGIN IMMEDIATE");
writeFileSync(heldMarker, "1");
const end = Date.now() + Number(ms);
while (Date.now() < end) {}
db.exec("COMMIT");
db.close();
`;

// Child processes load the real DiskArtifacts through the repo's strip-types
// resolver, exactly like src/main.ts does. Every marker lives under the shared
// temporary dataDir; nothing is written into the repository checkout.
const REGISTER = `
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { existsSync, writeFileSync } from "node:fs";
await register("./register-ts.mjs", pathToFileURL("./src/migrate-main.ts").href);
const { DiskArtifacts } = await import("./src/infra/store/postgres/disk.ts");
`;

const GC_SCRIPT = `
const [root, sha, dev, ino, gcMarker, tryingMarker, doneMarker] = process.argv.slice(1);
const disk = new DiskArtifacts(root, "host-gc", {
  afterGenerationCheck: () => {
    writeFileSync(gcMarker, "1");
    const end = Date.now() + 4000;
    while (!existsSync(tryingMarker) && Date.now() < end) {}
  },
});
disk.removeGeneration(sha, { dev: Number(dev), ino: Number(ino) });
writeFileSync(doneMarker, "1");
`;

const PUB_SCRIPT = `
const [root, text, waitMarker, tryingMarker, doneMarker] = process.argv.slice(1);
const disk = new DiskArtifacts(root, "host-pub");
const end = Date.now() + 1500;
while (!existsSync(waitMarker) && Date.now() < end) {}
writeFileSync(tryingMarker, "1");
await disk.put(new TextEncoder().encode(text));
writeFileSync(doneMarker, "1");
`;

function launch(script: string, args: string[]): ChildProcess {
  return spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, ...args], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "ignore", "pipe"],
  });
}

function exitOf(child: ChildProcess, ms: number): Promise<{ code: number | null; stderr: string }> {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`child timed out: ${stderr}`));
    }, ms);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

it("R14-02 put always installs a fresh inode for identical bytes", async () => {
  const root = tmp("r14-02-node");
  const disk = await open(root);
  const bytes = new TextEncoder().encode("r14-02 fresh inode");
  const sha = sha256(bytes);
  await disk.put(bytes);
  const before = lstatSync(blobPath(root, sha)).ino;
  await disk.put(bytes);
  const after = lstatSync(blobPath(root, sha)).ino;
  expect(after).not.toBe(before);
  expect(disk.read(sha)).toEqual(bytes);
});

it("R14-02 put blocks while another OS process holds the blob lock", async () => {
  const root = tmp("r14-02-lock");
  mkdirSync(join(root, "blobs"), { recursive: true, mode: 0o700 });
  const disk = await open(root);
  // Seed the lock file so both processes share the same one.
  await disk.put(new TextEncoder().encode("seed"));
  const lockPath = join(root, "blobs", ".blob-fs.lock");
  const heldMarker = join(root, "held");
  const child = launch(HOLD_SCRIPT, [lockPath, heldMarker, "900"]);
  const held = exitOf(child, 10_000);
  for (let i = 0; i < 200 && !existsSync(heldMarker); i += 1) await sleep(10);
  expect(existsSync(heldMarker)).toBe(true);
  const bytes = new TextEncoder().encode("r14-02 cross-process bytes");
  const started = Date.now();
  await disk.put(bytes);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(500);
  expect(disk.read(sha256(bytes))).toEqual(bytes);
  const outcome = await held;
  expect(outcome.code, outcome.stderr).toBe(0);
});

it("R14-02 a publish between the generation check and the unlink survives GC", async () => {
  const root = tmp("r14-02-gc");
  const bytes = new TextEncoder().encode("r14-02 gc interleave");
  const sha = sha256(bytes);
  let disk: Disk | undefined;
  const hooks: DiskHooks = {
    afterGenerationCheck: (): void => { disk?.rotateGeneration(sha); },
  };
  disk = await open(root, hooks);
  await disk.put(bytes);
  const gen = disk.inspectGeneration(sha);
  if (gen === null) throw new Error("generation missing");
  disk.removeGeneration(sha, gen);
  expect(disk.read(sha)).toEqual(bytes);
  expect(lstatSync(blobPath(root, sha)).ino).not.toBe(gen.ino);
});

it("R14-02 a stale GC in one process cannot unlink bytes another process publishes", async () => {
  const root = tmp("r14-02-xproc");
  const disk = await open(root);
  const text = "r14-02 cross-process gc";
  const bytes = new TextEncoder().encode(text);
  const sha = sha256(bytes);
  await disk.put(bytes);
  const gen = disk.inspectGeneration(sha);
  if (gen === null) throw new Error("generation missing");
  const gcMarker = join(root, "gc-at");
  const tryingMarker = join(root, "pub-trying");
  const gcDone = join(root, "gc-done");
  const pubDone = join(root, "pub-done");
  const gc = launch(REGISTER + GC_SCRIPT, [root, sha, String(gen.dev), String(gen.ino), gcMarker, tryingMarker, gcDone]);
  const pub = launch(REGISTER + PUB_SCRIPT, [root, text, gcMarker, tryingMarker, pubDone]);
  const [gcOut, pubOut] = await Promise.all([exitOf(gc, 20_000), exitOf(pub, 20_000)]);
  expect(gcOut.code, gcOut.stderr).toBe(0);
  expect(pubOut.code, pubOut.stderr).toBe(0);
  // The GC must reach the generation-check hook while holding the blob lock;
  // the publisher reports its attempt from inside that window.
  expect(existsSync(gcMarker)).toBe(true);
  expect(existsSync(tryingMarker)).toBe(true);
  expect(existsSync(gcDone)).toBe(true);
  expect(existsSync(pubDone)).toBe(true);
  expect(disk.read(sha)).toEqual(bytes);
  expect(lstatSync(blobPath(root, sha)).ino).not.toBe(gen.ino);
});
