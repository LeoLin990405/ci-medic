// R9-02 (Auditor 1 #2 / C6-FAC-01a[a], C6-STOP-01, D-3):
// MockWorkerRunner.dispose() MUST NOT treat session.isExited() or abnormal launcher exit
// (groupEmptyConfirmed: false / launcherExitedAbnormally: true) as clean group disappearance.
// It must run persisted-identity Group B reclaim to kernel ESRCH, or reject with unconfirmed error.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMockWorkerRunner } from "../../../src/execution/index.js";

const tmpDirs: string[] = [];
const pgidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(() => {
  for (const pgid of pgidsToKill.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R9-02: MockWorkerRunner.dispose() enforces groupEmptyConfirmed on abnormal launcher exit", () => {
  it("reclaims live Group B to kernel ESRCH when launcher already exited abnormally (groupEmptyConfirmed: false) before dispose()", async () => {
    const root = makeTempDir("cimedic-r9-02-abn-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(dataDir, "workspaces", "t_r9_02_a", "tree");
    fs.mkdirSync(treeDir, { recursive: true });

    let sawHeartbeat = false;
    const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
    const started = await runner.start({
      goalId: "g_r9_02_a",
      taskId: "t_r9_02_a",
      outboxId: "o_r9_02_a",
      workspaceDir: treeDir,
      mode: "hang_ignore_term",
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("heartbeat 1")) {
          sawHeartbeat = true;
        }
      },
    });
    await started.handle.release();
    const launcherPid = started.handle.launcherPid;
    const workerPgid = started.handle.pgid;
    pgidsToKill.push(workerPgid);

    const dl = Date.now() + 3000;
    while (!sawHeartbeat && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sawHeartbeat).toBe(true);
    expect(isGroupAlive(workerPgid)).toBe(true);

    // Kill Group A (launcher) abnormally so launcher exits without confirming Group B empty!
    process.kill(launcherPid, "SIGKILL");
    const exitInfo = await started.handle.wait();
    expect(exitInfo.groupEmptyConfirmed).toBe(false);
    expect(exitInfo.launcherExitedAbnormally).toBe(true);
    expect(isGroupAlive(workerPgid)).toBe(true);

    // dispose() MUST NOT short-circuit on session.isExited(); it MUST reclaim live Group B to ESRCH!
    await started.dispose();
    expect(isGroupAlive(workerPgid)).toBe(false);
  }, 12000);

  it("rejects dispose() with unconfirmed error when launcher exits abnormally and Group B cannot be verified/reclaimed", async () => {
    const root = makeTempDir("cimedic-r9-02-unconf-");
    const dataDir = path.join(root, "data");
    const taskId = "t_r9_02_b";
    const outboxId = "o_r9_02_b";
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    fs.mkdirSync(treeDir, { recursive: true });

    let sawHeartbeat = false;
    const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
    const started = await runner.start({
      goalId: "g_r9_02_b",
      taskId,
      outboxId,
      workspaceDir: treeDir,
      mode: "hang_ignore_term",
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("heartbeat 1")) {
          sawHeartbeat = true;
        }
      },
    });
    await started.handle.release();
    const launcherPid = started.handle.launcherPid;
    const workerPgid = started.handle.pgid;
    pgidsToKill.push(workerPgid);

    const dl = Date.now() + 3000;
    while (!sawHeartbeat && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sawHeartbeat).toBe(true);

    // Corrupt worker.pid so persisted identity cannot verify Group B ownership
    const pidFile = path.join(dataDir, "workspaces", taskId, ".cimedic", outboxId, "worker.pid");
    fs.writeFileSync(pidFile, "{corrupt-json", "utf8");

    // Kill launcher abnormally while Group B stays alive
    process.kill(launcherPid, "SIGKILL");
    const exitInfo = await started.handle.wait();
    expect(exitInfo.groupEmptyConfirmed).toBe(false);
    expect(isGroupAlive(workerPgid)).toBe(true);

    await expect(started.dispose()).rejects.toThrow(/unconfirmed/i);
  }, 12000);
});
