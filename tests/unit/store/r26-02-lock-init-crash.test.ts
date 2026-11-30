// R26-02: crashing before the identity COMMIT must recover on the next open.
// Two competing recoverers must never hold the blob lock at the same time; the
// test records every held interval and asserts strict mutual exclusion
// (overlap === 0), not merely that each process reported success.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r26-02-body");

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

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: Record<string, unknown>) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a");
}

interface TraceRow {
  pid: number;
  phase: "acquire" | "release";
  t: number;
}

/** Hold the cross-process blob lock for a short, recorded interval. */
function lockOnce(dir: string, hostId: string, trace: string, env: Record<string, string> = {}): Promise<{ ok: boolean; name?: string }> {
  const hook = join(dir, `hook-${hostId}.mjs`);
  const worker = join(dir, `worker-${hostId}.mjs`);
  const lockUrl = pathToFileURL(repoPath("src/infra/store/postgres/blob-lock.ts")).href;
  writeFileSync(hook, HOOK);
  writeFileSync(worker, [
    'import { appendFileSync, lstatSync } from "node:fs";',
    'import { join } from "node:path";',
    `const { acquireBlobLock, releaseBlobLock } = await import(${JSON.stringify(lockUrl)});`,
    "const trace = process.env.C2_LOCK_TRACE;",
    "const blobs = join(process.argv[2], \"blobs\");",
    "const info = lstatSync(blobs);",
    "const record = (phase) => appendFileSync(trace, JSON.stringify({ pid: process.pid, phase, t: Date.now() }) + \"\\n\");",
    "try {",
    "  let taken;",
    "  for (;;) {",
    "    taken = await acquireBlobLock(blobs, info.dev, info.ino, 100, 8_000);",
    "    if (taken.ok) break;",
    "    if (!taken.busy) throw new Error(\"blob lock failed instead of waiting\");",
    "    await new Promise((resolve) => setTimeout(resolve, 10));",
    "  }",
    '  record("acquire");',
    "  await new Promise((resolve) => setTimeout(resolve, 30));",
    '  record("release");',
    "  await releaseBlobLock(blobs, true, 8_000);",
    "  process.send({ ok: true }, () => process.exit(0));",
    "} catch (error) {",
    "  process.send({ ok: false, name: error instanceof Error ? error.name : \"Error\" }, () => process.exit(1));",
    "}",
    "",
  ].join("\n"));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--import", hook, worker, dir], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
    env: { ...process.env, ...env, C2_LOCK_TRACE: trace },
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
      child.kill("SIGKILL");
      finish({ ok: false, name: "timeout" });
    }, 8_000);
    child.on("message", (message: { ok?: boolean; name?: string }) => {
      finish({ ok: message.ok === true, name: message.name });
    });
    child.on("exit", (code) => {
      if (!settled) finish({ ok: false, name: `exit-${String(code)}` });
    });
  });
}

function intervals(trace: string): Array<{ pid: number; start: number; end: number }> {
  let rows: TraceRow[] = [];
  try {
    rows = readFileSync(trace, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as TraceRow);
  } catch {
    return [];
  }
  const open = new Map<number, number>();
  const out: Array<{ pid: number; start: number; end: number }> = [];
  for (const row of rows) {
    if (row.phase === "acquire") {
      open.set(row.pid, row.t);
      continue;
    }
    const start = open.get(row.pid);
    if (start === undefined) continue;
    open.delete(row.pid);
    out.push({ pid: row.pid, start, end: row.t });
  }
  return out;
}

function overlapCount(held: Array<{ pid: number; start: number; end: number }>): number {
  let overlap = 0;
  for (let a = 0; a < held.length; a += 1) {
    for (let b = a + 1; b < held.length; b += 1) {
      const left = held[a]!;
      const right = held[b]!;
      if (left.pid === right.pid) continue;
      if (left.start < right.end && right.start < left.end) overlap += 1;
    }
  }
  return overlap;
}

async function crashThenRecover(delayMs: number): Promise<void> {
  const dir = dataDir(`r26-02-${delayMs}`);
  const blobs = join(dir, "blobs");
  mkdirSync(blobs, { recursive: true, mode: 0o700 });
  chmodSync(blobs, 0o700);
  const trace = join(dir, "lock-trace.jsonl");
  // Crash after the identity INSERT but before its COMMIT: the transaction rolls
  // back, the lock file and the persistent bootstrap mutex remain.
  const crashed = await lockOnce(dir, "crash", trace, {
    C2_LOCK_CRASH_AFTER: "precommit",
    NODE_ENV: "test",
  });
  expect(crashed.ok, "precommit crash unexpectedly succeeded").toBe(false);
  expect(existsSync(join(blobs, ".blob-fs.lock")), "crash left no lock file").toBe(true);
  expect(existsSync(join(blobs, ".blob-fs.boot")), "bootstrap mutex missing after crash").toBe(true);
  expect(existsSync(join(blobs, ".c2-lock-root")), "precommit crash ran past identity COMMIT").toBe(false);
  expect(existsSync(join(dir, ".c2-blob-initialized")), "precommit crash wrote the volume marker").toBe(false);
  writeFileSync(trace, "");
  // Two overlapping recoverers: each takes the recovered lock in turn.
  const first = lockOnce(dir, "a", trace);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  const second = lockOnce(dir, "b", trace);
  const outcomes = await Promise.all([first, second]);
  expect(
    outcomes.filter((item) => item.ok).length,
    `recovery left zero winners: ${JSON.stringify(outcomes)}`,
  ).toBe(2);
  const held = intervals(trace);
  const recoveredPids = new Set(held.map((item) => item.pid));
  expect(recoveredPids.size, `recoverers recorded no lock interval: ${JSON.stringify(held)}`).toBe(2);
  expect(overlapCount(held), `recoverers overlapped on the blob lock: ${JSON.stringify(held)}`).toBe(0);
  const lockPath = join(blobs, ".blob-fs.lock");
  expect(existsSync(lockPath), "lock file missing after recovery").toBe(true);
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
}

it("R26-02 precommit crash recovers with strict mutual exclusion", async () => {
  await crashThenRecover(20);
}, 40_000);

it("R26-02 simultaneous precommit recovery also holds one lock interval at a time", async () => {
  await crashThenRecover(0);
}, 40_000);
