// R22-04: putBlob's 10s budget covers the publish, not only the lock wait.
// A timed-out write must not land after the error, and timing out one data
// root must not drop the lock held for a different data root.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r22-04-body");

const PROBE = [
  'const fs = require("node:fs");',
  'const { DatabaseSync } = require("node:sqlite");',
  "function publish(path, text) {",
  "  const tmp = path + \".tmp\";",
  "  fs.writeFileSync(tmp, text);",
  "  fs.renameSync(tmp, path);",
  "}",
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

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
}

class UploadDb {
  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    if (sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    return { rows: [] };
  }
}

async function openStore(dir: string, hooks?: { beforeFinalInstall?: () => Promise<void> | void }): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: UploadDb, config: unknown, hooks?: { beforeFinalInstall?: () => Promise<void> | void }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, new UploadDb(), { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() >= deadline) throw new Error("publish hook was not entered");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function publishedLeaves(dir: string): string[] {
  const blobs = join(dir, "blobs");
  if (!existsSync(blobs)) return [];
  const leaves: string[] = [];
  for (const prefix of readdirSync(blobs)) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    const sub = join(blobs, prefix);
    if (!statSync(sub).isDirectory()) continue;
    for (const name of readdirSync(sub)) {
      if (/^[0-9a-f]{64}$/.test(name)) leaves.push(join(sub, name));
    }
  }
  return leaves;
}

async function probeLock(database: string, result: string): Promise<string> {
  const child = spawn(process.execPath, ["-e", PROBE, database, result], { execArgv: [], stdio: "ignore" });
  const deadline = Date.now() + 3_000;
  try {
    for (;;) {
      try {
        const text = readFileSync(result, "utf8");
        if (text.length > 0) return text;
      } catch {
        // The probe has not renamed its result into place yet.
      }
      if (Date.now() >= deadline) throw new Error("lock probe left no result");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    child.kill();
  }
}

it("R22-04 a timed-out publish does not land later and keeps another data root's lock", async () => {
  const dirA = dataDir("r22-04-a");
  const dirB = dataDir("r22-04-b");
  let releaseA = (): void => {};
  let releaseB = (): void => {};
  let enteredA = false;
  let enteredB = false;
  let slowA = true;
  const storeA = await openStore(dirA, {
    beforeFinalInstall() {
      if (!slowA) return;
      slowA = false;
      enteredA = true;
      return new Promise<void>((resolve) => {
        releaseA = resolve;
      });
    },
  });
  const storeB = await openStore(dirB, {
    beforeFinalInstall() {
      enteredB = true;
      return new Promise<void>((resolve) => {
        releaseB = resolve;
      });
    },
  });
  const started = Date.now();
  const pendingA = storeA.putBlob(BODY);
  let pendingB: Promise<{ sha256: string; bytes: number }> = Promise.resolve({ sha256: "", bytes: 0 });
  let thrown: unknown;
  try {
    await waitFor(() => enteredA);
    // Start the second root late, so its own 10s budget is still open when
    // the first root's budget expires.
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    pendingB = storeB.putBlob(BODY);
    await waitFor(() => enteredB);
    try {
      await pendingA;
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(8_000);
    expect(elapsed).toBeLessThanOrEqual(10_750);
    expect(await probeLock(join(dirB, "blobs", ".blob-fs.lock"), join(dirB, "probe-result"))).toBe("busy");
    releaseA();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(publishedLeaves(dirA), "the timed-out publish landed after the error").toEqual([]);
    const retry = await storeA.putBlob(BODY);
    const leaf = join(dirA, "blobs", retry.sha256.slice(0, 2), retry.sha256);
    const inode = statSync(leaf).ino;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(statSync(leaf).ino).toBe(inode);
    expect(createHash("sha256").update(readFileSync(leaf)).digest("hex")).toBe(retry.sha256);
  } finally {
    releaseA();
    releaseB();
    await Promise.allSettled([pendingA, pendingB]);
  }
}, 30_000);
