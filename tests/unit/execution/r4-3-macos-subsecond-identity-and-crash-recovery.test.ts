// R4-3 (A1-#3 / A2-C3 / D-1 / C6-TR-03 / C6-TR-09b):
// macOS sub-second kernel process start identity via libSystem proc_pidinfo,
// preflight verification of sub-second identity, and REAL launcher-SIGKILL crash recovery of Group B.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { createDefaultSystemOps, createProcessControl } from "../../../src/execution/adapters/process/process-control.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { isSubsecondStartTime } from "../../../src/execution/domain/process-identity.js";

const tmpDirs: string[] = [];
const pidsToClean: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of pidsToClean.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("R4-3: macOS sub-second proc_pidinfo identity, preflight check, and real launcher-crash Group B recovery", () => {
  it("createDefaultSystemOps().readProcStartTime returns microsecond precision on darwin (or ticks on linux)", async () => {
    const ops = createDefaultSystemOps();
    const startTime = await ops.readProcStartTime?.(process.pid);
    expect(typeof startTime).toBe("string");
    expect(startTime).not.toBeNull();
    expect(isSubsecondStartTime(startTime ?? "")).toBe(true);
    if (process.platform === "darwin") {
      expect(startTime).toMatch(/^\d+\.\d{6}$/);
    }
  });

  it("real launcher SIGKILL crash recovery: worker.pid has sub-second leader_start and real createProcessControl kills & confirms Group B empty", async () => {
    const root = makeTempDir("cimedic-r4-3-crash-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(root, "tree");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });

    const outboxId = "cmd_r4_3_crash_recover";
    const taskId = "t_r4_3_crash";
    const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
    let resolveBooted!: () => void;
    const bootedPromise = new Promise<void>((r) => {
      resolveBooted = r;
    });
    const started = await runner.start({
      goalId: "g_r4_3_crash",
      taskId,
      outboxId,
      workspaceDir: treeDir,
      mode: "hang_ignore_term",
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("heartbeat")) {
          resolveBooted();
        }
      },
    });

    await started.handle.release();
    // Wait for mock-worker to finish booting & flush its initial heartbeat before killing launcher
    await Promise.race([bootedPromise, new Promise<void>((r) => setTimeout(r, 1500))]);
    const launcherPid = started.handle.launcherPid;
    const workerPgid = started.handle.pgid;
    pidsToClean.push(launcherPid, workerPgid);

    const runtime = createFsExecutionRuntime(dataDir, createGitVcs());
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const pidRec = runtime.readWorkerPid(metaDir);
    const launcherRec = runtime.readLauncherRecordState?.(metaDir);

    expect(pidRec).not.toBeNull();
    expect(isSubsecondStartTime(pidRec?.leader_start ?? "")).toBe(true);
    expect(launcherRec?.status).toBe("ok");
    if (launcherRec?.status === "ok") {
      expect(isSubsecondStartTime(launcherRec.record.launcher_start)).toBe(true);
    }

    // Abruptly SIGKILL Group A (launcher.js) while Group B (hang_ignore_term) stays alive!
    process.kill(launcherPid, "SIGKILL");
    const abnormalExit = await started.handle.wait();
    expect(abnormalExit.launcherExitedAbnormally).toBe(true);

    // Group B must still be alive right after launcher died
    let groupBAlive = false;
    try {
      process.kill(-workerPgid, 0);
      groupBAlive = true;
    } catch {
      groupBAlive = false;
    }
    expect(groupBAlive).toBe(true);

    // Now recover with the REAL default ProcessControl adapter (zero mocks!)
    const pc = createProcessControl();
    const stopped = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId,
      pidRecord: pidRec,
      launcherRecord: launcherRec?.status === "ok" ? launcherRec.record : null,
      hasLauncherOnly: false,
      graceMs: 100,
      directSigkill: true,
      deadlineMs: Date.now() + 5000,
      singleScanTimeoutMs: 2000,
      finalScanTimeoutMs: 2000,
    });

    expect(stopped).toEqual({ confirmedGone: true, reason: "confirmed_empty" });

    // Confirm at OS level that Group B is genuinely gone
    let stillAlive = false;
    try {
      process.kill(-workerPgid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }
    expect(stillAlive).toBe(false);
  });

  it("preflightSandbox rejects a launcher that reports coarse 1-second lstart instead of sub-second start identity", () => {
    const root = makeTempDir("cimedic-r4-3-preflight-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // Create a fake launcher script that reports coarse 1s lstart in ready/started frames
    const coarseLauncher = path.join(root, "coarse-launcher.mjs");
    fs.writeFileSync(
      coarseLauncher,
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "init") {
      process.stdout.write(JSON.stringify({ type: "ready", launcher_pid: process.pid, launcher_start: "Fri Nov 28 09:30:00 2026", pgid_A: process.pid }) + "\\n");
    } else if (msg.type === "release") {
      process.stdout.write(JSON.stringify({ type: "started", pgid: process.pid, leader_pid: process.pid, leader_start: "Fri Nov 28 09:30:00 2026" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "exited", exitCode: 0, signal: null, groupEmptyConfirmed: true }) + "\\n");
      process.exit(0);
    }
  }
});
`,
      "utf8",
    );

    const badRes = preflightSandbox("worktree", { dataDir, launcherScriptPath: coarseLauncher });
    expect(badRes.ok).toBe(false);

    // Real launcher MUST pass preflight with sub-second identity!
    const goodRes = preflightSandbox("worktree", { dataDir, requireSeatbelt: false } as Parameters<typeof preflightSandbox>[1]);
    expect(goodRes.ok).toBe(true);
  });
});
