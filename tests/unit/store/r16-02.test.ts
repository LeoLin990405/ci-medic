// R16-02: a caller still waiting on SQLite must not look like the lock holder.
// An independent publish that arrives during that wait must not mutate files.
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  stage(bytes: Uint8Array): { sha256: string; bytes: number };
  publish(sha: string, confirm?: () => Promise<void>, signal?: AbortSignal): Promise<void>;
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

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

function lockHeld(lockPath: string): boolean {
  const probe = new DatabaseSync(lockPath);
  probe.exec("PRAGMA busy_timeout = 0");
  try {
    probe.exec("BEGIN IMMEDIATE");
    probe.exec("ROLLBACK");
    return false;
  } catch {
    return true;
  } finally {
    probe.close();
  }
}

function filesOf(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string, prefix: string): void => {
    let names: string[] = [];
    try { names = readdirSync(current); } catch { return; }
    for (const name of names) {
      const path = join(current, name);
      const rel = prefix.length === 0 ? name : `${prefix}/${name}`;
      const info = lstatSync(path);
      if (info.isDirectory()) walk(path, rel);
      else if (!name.endsWith("-journal") && !name.endsWith("-wal") && !name.endsWith("-shm")) {
        // SQLite transient files belong to the lock, not the blob tree. Their
        // presence depends on when the lock helper is between statements.
        out.push(`${rel}:${String(info.size)}`);
      }
    }
  };
  walk(dir, "");
  out.sort();
  return out;
}

it("R16-02 an independent publish performs no file mutation while another caller waits on the external blob lock", async () => {
  const root = tmp("r16-02");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let opens = 0;
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeBlobOpen?: () => void }) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(root, "host-a", { beforeBlobOpen() { opens += 1; } });
  await disk.put(new TextEncoder().encode("r16-02-seed"));
  const firstStaged = disk.stage(new TextEncoder().encode("r16-02-first"));
  const secondStaged = disk.stage(new TextEncoder().encode("r16-02-second"));
  const lockPath = join(root, "blobs", ".blob-fs.lock");
  const heldMarker = join(root, "held");
  const child = launch(HOLD_SCRIPT, [lockPath, heldMarker, "8000"]);
  const held = exitOf(child, 20_000);
  const controller = new AbortController();
  let firstSeen: Promise<unknown> = Promise.resolve();
  let secondSeen: Promise<unknown> = Promise.resolve();
  try {
    for (let i = 0; i < 600 && !existsSync(heldMarker); i += 1) await sleep(5);
    expect(lockHeld(lockPath)).toBe(true);
    const opensBefore = opens;
    const first = disk.publish(firstStaged.sha256, undefined, controller.signal);
    firstSeen = first.then(() => "resolved" as const, (error: unknown) => error);
    for (let i = 0; i < 200 && opens === opensBefore; i += 1) await sleep(5);
    expect(opens).toBeGreaterThan(opensBefore);
    // Let the first publish reach its cross-process lock wait so its boot
    // journal is on disk before the no-mutation snapshot is taken.
    await sleep(30);
    const before = filesOf(join(root, "blobs"));
    const second = disk.publish(secondStaged.sha256);
    secondSeen = second.then(() => "resolved" as const, (error: unknown) => error);
    await sleep(40);
    expect(filesOf(join(root, "blobs"))).toEqual(before);
    const queued = await Promise.race([secondSeen, sleep(0).then(() => "pending" as const)]);
    expect(queued).toBe("pending");
    const started = performance.now();
    controller.abort();
    const aborted = await Promise.race([
      firstSeen,
      sleep(250).then(() => "slow" as const),
    ]);
    expect(aborted).toMatchObject({ name: "Aborted" });
    expect(performance.now() - started).toBeLessThan(200);
    const still = await Promise.race([secondSeen, sleep(20).then(() => "pending" as const)]);
    expect(still).toBe("pending");
    expect(filesOf(join(root, "blobs"))).toEqual(before);
    child.kill("SIGKILL");
    await held.catch(() => undefined);
    await second;
    expect(filesOf(join(root, "blobs")).some((line) => line.startsWith(`${secondStaged.sha256.slice(0, 2)}/${secondStaged.sha256}:`))).toBe(true);
  } finally {
    controller.abort();
    child.kill("SIGKILL");
    await held.catch(() => undefined);
    await firstSeen.catch(() => undefined);
    await secondSeen.catch(() => undefined);
  }
}, 15_000);
