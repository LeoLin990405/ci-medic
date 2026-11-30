// R10-01 (Auditor 2 #1, Auditor 1 Imp #1, #2, Auditor 2 Imp #1, #2):
// 1. preflightSandbox("worktree", { dataDir }) succeeds on a pure git + Node 26 host with NO /usr/bin/python3.
// 2. Out-of-process SIGKILL watchdog runs in pure Node 26 (src/execution/watchdog.mjs) with zero python3
//    dependency, survives launcher SIGKILL mid-grace, and enforces SIGKILL monotonic_ms >= SIGTERM monotonic_ms.
// 3. MockWorkerRunner.dispose() shares one unified deadline across launcher reap + Group A/B kernel ESRCH
//    and avoids spurious fallback full-UID scans after clean launcher exit (even under concurrent workers).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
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

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const pgid of pgidsToKill.splice(0)) {
    if (pgid > 1) {
      try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R10-01: Remove undeclared python3 host dep, pure Node 26 watchdog, and unified dispose() budget", () => {
  it("preflightSandbox('worktree') succeeds without /usr/bin/python3 on Linux while failing closed with sandbox_unavailable on Darwin when proc_pidinfo python3 probe is missing (A1 C6, A2 Imp #3)", () => {
    const root = makeTempDir("cimedic-r10-01-pre-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const origStatSync = fs.statSync;
    vi.spyOn(fs, "statSync").mockImplementation((...args: Parameters<typeof fs.statSync>) => {
      if (String(args[0]).includes("python3")) {
        const err = new Error("ENOENT: no such file or directory, stat '/usr/bin/python3'") as Error & { code?: string };
        err.code = "ENOENT";
        throw err;
      }
      return origStatSync(...args);
    });

    const res = preflightSandbox("worktree", { dataDir, requireSeatbelt: false } as Parameters<typeof preflightSandbox>[1]);
    if (process.platform === "darwin") {
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toMatch(/sandbox_unavailable/i);
      }
    } else {
      expect(res.ok).toBe(true);
    }
  }, 10_000);

  it("runs out-of-process SIGKILL watchdog in pure Node 26 (watchdog.mjs) surviving launcher SIGKILL and keeping SIGKILL >= SIGTERM (A1 Imp #2, A2 Imp #2)", async () => {
    const watchdogPath = path.resolve("src/execution/watchdog.mjs");
    expect(fs.existsSync(watchdogPath)).toBe(true);

    const root = makeTempDir("cimedic-r10-01-wd-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t_wd", ".cimedic", "o_wd");
    const treeDir = path.join(dataDir, "workspaces", "t_wd", "tree");
    const tempDir = path.join(dataDir, "workspaces", "t_wd", "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const readyFile = path.join(root, "term-ready.txt");
    const childScript = [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      `fs.writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, "READY");`,
      `fs.renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)});`,
      "setInterval(() => {}, 1000);",
    ].join("\n");

    // On Linux, watchdog.mjs & launcher.js use pure Node /proc/<pid>/stat with ZERO python3 dependency!
    // On macOS, R11-03 (A1 #3 / A2 #6) requires exact microsecond proc_pidinfo parity across launcher, watchdog, and recovery.
    const missingPy = path.join(root, "no-such-python3");
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r10_01_wd",
      taskId: "t_wd",
      outboxId: "o_wd",
      role: "worker",
      command: process.execPath,
      args: ["-e", childScript],
      ...(process.platform === "linux" ? { pythonBinary: missingPy } : {}),
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 4000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);

    // Start 200ms stop grace (pure Node 26 watchdog armed), then SIGKILL launcher mid-grace!
    await session.stop(200);
    await new Promise((r) => setTimeout(r, 40));
    session.killLauncherHard();

    // Pure Node 26 watchdog MUST kill SIGTERM-ignoring Group B to kernel ESRCH within bounded time!
    const deadDl = Date.now() + 3000;
    while (isGroupAlive(started.pgid) && Date.now() < deadDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isGroupAlive(started.pgid)).toBe(false);

    // Verify lifecycle timestamps satisfy SIGKILL - SIGTERM >= 0 (never negative!)
    await new Promise((r) => setTimeout(r, 100));
    const rows = readLifecycleFromDir(dataDir, "g_r10_01_wd");
    const termRow = rows.find((r) => r.kind === "signal" && r.signal === "SIGTERM");
    const killRow = rows.find((r) => r.kind === "signal" && r.signal === "SIGKILL");
    expect(killRow).toBeDefined();
    if (termRow && killRow) {
      expect(killRow.monotonic_ms - termRow.monotonic_ms).toBeGreaterThanOrEqual(0);
    }

    // Smoke-check watchdog.mjs runs cleanly with Node 26 alone
    const syntax = spawnSync(process.execPath, ["--check", watchdogPath], { encoding: "utf8" });
    expect(syntax.status).toBe(0);
  }, 12_000);

  it("MockWorkerRunner.dispose() shares a unified reap budget and confirms clean concurrent exits without falling back to unconfirmed full-UID scans (A2 #1, A1 Imp #1)", async () => {
    const root = makeTempDir("cimedic-r10-01-disp-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
    const concurrency = 5;

    const origOpenSync = fs.openSync;
    const disposeActiveOutboxes = new Set<string>();
    const fallbackMetadataOpensByOutbox = new Map<string, number>();
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      for (const oid of disposeActiveOutboxes) {
        if (p.includes(oid) && (p.endsWith("launcher.json") || p.endsWith("worker.pid"))) {
          fallbackMetadataOpensByOutbox.set(oid, (fallbackMetadataOpensByOutbox.get(oid) ?? 0) + 1);
        }
      }
      return origOpenSync(...args);
    });

    await Promise.all(
      Array.from({ length: concurrency }, async (_, idx) => {
        const taskId = `t_r10_01_${idx}`;
        const outboxId = `o_r10_01_${idx}`;
        const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
        fs.mkdirSync(treeDir, { recursive: true });

        let sawHeartbeat = false;
        const started = await runner.start({
          goalId: "g_r10_01_disp",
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
        try {
          await started.handle.release();
          const pgid = started.handle.pgid;
          pgidsToKill.push(pgid);
          const dl = Date.now() + 4000;
          while (!sawHeartbeat && Date.now() < dl) {
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(sawHeartbeat).toBe(true);
          await started.handle.stop(120);
          const exitInfo = await started.handle.wait();
          expect(exitInfo.groupEmptyConfirmed).toBe(true);
          // Immediately invoke dispose() right after session.wait() resolves on the exited frame
          // (the exact race window where launcher.js is still finishing process.exit(0)!)
          // Must wait briefly for launcher exit + kernel ESRCH WITHOUT falling into stopAndConfirmGroupB!
          const t0 = Date.now();
          disposeActiveOutboxes.add(outboxId);
          try {
            await started.dispose();
          } finally {
            disposeActiveOutboxes.delete(outboxId);
          }
          const dispMs = Date.now() - t0;
          expect(isGroupAlive(pgid)).toBe(false);
          expect(fallbackMetadataOpensByOutbox.get(outboxId) ?? 0).toBe(0);
          expect(dispMs).toBeLessThan(1500);
        } finally {
          try { await started.dispose(); } catch { /* already asserted */ }
        }
      }),
    );
  }, 15_000);
});
