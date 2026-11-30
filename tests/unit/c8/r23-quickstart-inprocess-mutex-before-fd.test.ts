// R23-01 (A1 #3): the same-process in-process mutex check MUST complete BEFORE opening any second
// file descriptor on the lock inode. On POSIX/macOS, closing ANY fd on an inode releases ALL fcntl
// record locks held by this process on that inode — so a rejected same-process contender that
// opens+closes a second fd silently unlocks the first holder's SQLite kernel lock.
// Coverage: 1 in-process holder + 1 same-process contender (rejected busy) + 1 independent OS child
// probing the POSIX lock conflict on the root flock BOTH BEFORE and AFTER the contender runs.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as quickstartMod from "../../../src/control/adapters/cli/quickstart.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function waitForFileContains(filePath: string, needle: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolveWait) => {
    const tick = (): void => {
      if (existsSync(filePath) && readFileSync(filePath, "utf8").includes(needle)) {
        resolveWait(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolveWait(false);
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

function isRealPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

/**
 * Independent OS child: tries to take the SAME SQLite EXCLUSIVE kernel lock on the root flock inode.
 * Reports `{ conflicting: true }` while another process holds the lock, `{ conflicting: false }` once unlocked.
 */
function probeRootFlockConflict(repoDir: string, label: string): Promise<{ conflicting: boolean }> {
  const flockPath = join(repoDir, ".quickstart.op.flock");
  const scriptPath = join(tmp(label), "probe.mjs");
  writeFileSync(
    scriptPath,
    `import { DatabaseSync } from "node:sqlite";
const flockPath = process.argv[2];
let conflicting = false;
let db = null;
try {
  db = new DatabaseSync(flockPath);
  db.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;");
  db.exec("ROLLBACK;");
} catch {
  conflicting = true;
} finally {
  if (db) {
    try { db.close(); } catch {}
  }
}
console.log(JSON.stringify({ conflicting }));
`,
  );
  const child = spawn(process.execPath, [scriptPath, flockPath], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise((resolveProbe, rejectProbe) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => {
      out += String(c);
    });
    child.stderr.on("data", (c) => {
      err += String(c);
    });
    child.on("close", () => {
      const trimmed = out.trim();
      if (trimmed) {
        try {
          resolveProbe(JSON.parse(trimmed) as { conflicting: boolean });
          return;
        } catch {
          rejectProbe(new Error(`invalid probe json: ${trimmed}`));
          return;
        }
      }
      rejectProbe(new Error(err.trim() || "probe produced no output"));
    });
  });
}

describe("R23-01 (A1 #3): same-process mutex check before opening a second fd on the lock inode", () => {
  it("rejected same-process contender never releases the holder's POSIX kernel lock (independent child probes before AND after)", async () => {
    const repoDir = tmp("r23-01-holder");
    writeFileSync(
      join(repoDir, ".env"),
      "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://app:pw@127.0.0.1:5432/cimedic\n",
    );
    mkdirSync(join(repoDir, "data"), { recursive: true });
    mkdirSync(join(repoDir, "src"), { recursive: true });
    const startedMarker = join(repoDir, "data", "host-started.txt");
    writeFileSync(
      join(repoDir, "src", "main.ts"),
      `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  process.exit(0);
});
writeFileSync(${JSON.stringify(startedMarker)}, "STARTED:" + String(process.pid) + "\\n");
setInterval(() => {}, 1000);
`,
    );

    let hostPid = 0;
    let contenderResult: { exitCode: number; stderr: string } | null = null;
    let probeBefore: { conflicting: boolean } | null = null;
    let probeAfter: { conflicting: boolean } | null = null;
    const fallbackStart = new Map<number, string>();
    const readProcId = (p: number) => {
      const real = quickstartMod.defaultReadProcessIdentity(p);
      if (real && real.os_start_time && real.cwd) return real;
      if (!isRealPidAlive(p)) return null;
      let ts = fallbackStart.get(p);
      if (!ts) {
        ts = `r23-os-start-${String(p)}`;
        fallbackStart.set(p, ts);
      }
      return {
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: ts,
        cwd: repoDir,
      };
    };
    try {
      const startRes = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: {},
        stopTimeoutMs: 5000,
        readProcessIdentity: readProcId,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        pollReady: async () => {
          const started = await waitForFileContains(startedMarker, "STARTED:", 8000);
          expect(started).toBe(true);

          // Probe 1 (independent OS child): holder's kernel lock MUST conflict.
          probeBefore = await probeRootFlockConflict(repoDir, "r23-01-probe-before");
          expect(probeBefore.conflicting, "holder must hold the kernel lock before contender").toBe(true);

          // Same-process contender: MUST be rejected busy WITHOUT opening/closing any fd on the flock inode.
          const contender = await runQuickstart({
            repoDir,
            args: ["--stop"],
            env: {},
            validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
          });
          contenderResult = { exitCode: contender.exitCode, stderr: contender.stderr ?? "" };
          expect(contender.exitCode).toBe(1);
          expect(contender.stderr).toMatch(/already in progress/i);

          // Probe 2 (independent OS child): holder's kernel lock MUST STILL conflict after the rejected contender.
          probeAfter = await probeRootFlockConflict(repoDir, "r23-01-probe-after");
          expect(
            probeAfter.conflicting,
            "rejected same-process contender must NOT release the holder's POSIX record lock",
          ).toBe(true);
          return true;
        },
      });
      expect(startRes.exitCode, startRes.stderr).toBe(0);
      expect(contenderResult).not.toBeNull();
      expect(probeBefore?.conflicting).toBe(true);
      expect(probeAfter?.conflicting).toBe(true);

      const pidFile = join(repoDir, "data", "quickstart.pid");
      expect(existsSync(pidFile)).toBe(true);
      hostPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isSafeInteger(hostPid) && hostPid > 0).toBe(true);

      // After the holder releases (start completed), the independent child MUST find the lock unlocked.
      const probeReleased = await probeRootFlockConflict(repoDir, "r23-01-probe-released");
      expect(probeReleased.conflicting, "lock must be released after holder completes").toBe(false);
    } finally {
      if (hostPid > 0 && isRealPidAlive(hostPid)) {
        try {
          process.kill(hostPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }, 30_000);
});
