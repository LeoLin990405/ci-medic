// R4-5 (A1-#5 / A2-C8 / C6-CON-01):
// Atomic stale probe-lock reclaim: eliminates read-then-unlink TOCTOU race across concurrent launchers,
// verifies process start-time identity against PID reuse, and guarantees at most 1 winner enters A->B lifecycle.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of sessionsToClean.splice(0)) {
    try {
      await s.stop(0);
    } catch {
      // ignore
    }
    try {
      s.killLauncherHard();
    } catch {
      // ignore
    }
    try {
      await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]);
    } catch {
      // ignore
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

describe("R4-5: Atomic stale probe-lock reclaim & PID-reuse identity verification", () => {
  it("4 concurrent launchers contending on the same stale probe lock produce EXACTLY 1 winner and 3 OVERLAP exits (across 3 rounds)", async () => {
    for (let round = 0; round < 3; round += 1) {
      const root = makeTempDir(`cimedic-r4-5-race-r${round}-`);
      const dataDir = path.join(root, "data");
      const probeDir = path.join(dataDir, "probe");
      const treeDir = path.join(root, "tree");
      const tempDir = path.join(root, "tmp");
      fs.mkdirSync(probeDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const taskId = `t_r4_5_race_${round}`;
      const lockPath = path.join(probeDir, `${taskId}.lock`);
      // Plant a stale probe lock belonging to a definitely-dead PID
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: 999999,
          pgid_B: 999998,
          launcher_start: "1000000000.000001",
          leader_start: "1000000000.000002",
          outbox_id: "o_dead_prior",
          task_id: taskId,
          created_at: "2026-01-01T00:00:00.000Z",
        }),
        "utf8",
      );

      // Launch 4 concurrent launchers simultaneously to trigger the read-then-unlink TOCTOU window
      const racers = [0, 1, 2, 3].map((i) => {
        const metaDir = path.join(dataDir, `meta-${i}`);
        fs.mkdirSync(metaDir, { recursive: true });
        return startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_r4_5",
          taskId,
          outboxId: `o_r4_5_r${round}_w${i}`,
          role: "worker",
          command: process.execPath,
          args: ["-e", "setTimeout(() => process.exit(0), 250)"],
          chaosProbe: true,
          useSeatbelt: false,
        })
          .then((session) => {
            sessionsToClean.push(session);
            return { ok: true as const, idx: i, outboxId: `o_r4_5_r${round}_w${i}`, session };
          })
          .catch((err: unknown) => ({
            ok: false as const,
            idx: i,
            outboxId: `o_r4_5_r${round}_w${i}`,
            err: err instanceof Error ? err.message : String(err),
          }));
      });

      const results = await Promise.all(racers);
      const winners = results.filter((r) => r.ok);
      const losers = results.filter((r) => !r.ok);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(3);

      const winner = winners[0];
      if (!winner || !winner.ok) continue;

      // Verify the winning lock still exists and belongs exclusively to the winner
      expect(fs.existsSync(lockPath)).toBe(true);
      const lockContent = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { outbox_id?: string; pid?: number };
      expect(lockContent.outbox_id).toBe(winner.outboxId);
      expect(lockContent.pid).toBe(winner.session.launcherPid);

      // Verify all 3 losers recorded OVERLAP-<taskId>-<pid>
      const overlapFiles = fs.readdirSync(probeDir).filter((f) => f.startsWith(`OVERLAP-${taskId}-`));
      expect(overlapFiles).toHaveLength(3);

      await winner.session.release();
      const exitInfo = await winner.session.wait();
      expect(exitInfo.exitCode).toBe(0);
    }
  }, 15000);

  it("reclaims a stale lock when holder PID is alive ONLY due to PID reuse (mismatched sub-second launcher_start)", async () => {
    const root = makeTempDir("cimedic-r4-5-pidreuse-");
    const dataDir = path.join(root, "data");
    const probeDir = path.join(dataDir, "probe");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(probeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const taskId = "t_r4_5_pidreuse";
    const lockPath = path.join(probeDir, `${taskId}.lock`);
    // Use CURRENT live test PID, but with a DIFFERENT sub-second launcher_start (simulating PID reuse!)
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        launcher_start: "1000000000.000001",
        outbox_id: "o_old_reused_pid",
        task_id: taskId,
      }),
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r4_5_reuse",
      taskId,
      outboxId: "o_r4_5_new_owner",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      chaosProbe: true,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const overlapFiles = fs.readdirSync(probeDir).filter((f) => f.startsWith(`OVERLAP-${taskId}-`));
    expect(overlapFiles).toHaveLength(0);

    await session.release();
    const exitInfo = await session.wait();
    expect(exitInfo.exitCode).toBe(0);
  });

  it("refuses reclaim (exits 99 + OVERLAP) when lock holder PID AND sub-second launcher_start match a live process", async () => {
    const root = makeTempDir("cimedic-r4-5-live-");
    const dataDir = path.join(root, "data");
    const probeDir = path.join(dataDir, "probe");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(probeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const myStart = await createDefaultSystemOps().readProcStartTime?.(process.pid);
    expect(myStart).toBeTruthy();

    const taskId = "t_r4_5_live";
    const lockPath = path.join(probeDir, `${taskId}.lock`);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        launcher_start: myStart,
        outbox_id: "o_live_holder",
        task_id: taskId,
      }),
      "utf8",
    );
    const liveIno = fs.lstatSync(lockPath).ino;

    let failed = false;
    try {
      const s = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r4_5_live",
        taskId,
        outboxId: "o_r4_5_intruder",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        chaosProbe: true,
        useSeatbelt: false,
      });
      sessionsToClean.push(s);
    } catch {
      failed = true;
    }

    expect(failed).toBe(true);
    expect(fs.lstatSync(lockPath).ino).toBe(liveIno);
    const overlapFiles = fs.readdirSync(probeDir).filter((f) => f.startsWith(`OVERLAP-${taskId}-`));
    expect(overlapFiles).toHaveLength(1);
  });
});
