// R14-02 (Auditor 1 C2; Auditor 2 #3, Imp #1 / C6-STOP-01/01b, C6-TR-03b/09a/10a, R44b①, R45b, D-3):
// 1. Launcher MUST keep descendant tracking active until ALL known descendants are confirmed ESRCH —
//    NEVER closing/sealing `drained` before the descendant reap loop finishes — and MUST set allConfirmed=false
//    when `process.kill` throws a non-ESRCH error on a verified-live descendant.
// 2. Linux `/proc` lineage scanning MUST verify exact (pid, start_time) identity of EVERY seed PID BEFORE
//    walking its children (preventing recycled-PID unrelated children from being recorded/SIGKILL'd), and MUST
//    flag trackErr on `/proc` read/permission errors so `drained` is NEVER sealed.
// 3. Darwin custody watcher MUST accurately document NOTE_FORK|NOTE_EXIT + list_children (no misleading NOTE_TRACK
//    claim) and MUST wire `record_track_err(...)` on kqueue / list_children / list_all_pids errors.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function writeFakeProcEntry(procRoot: string, pid: number, ppid: number, pgrp: number, startTicks: string, childPids?: number[]): void {
  const pdir = path.join(procRoot, String(pid));
  fs.mkdirSync(pdir, { recursive: true });
  // /proc/<pid>/stat fields after ') ': [0]=state [1]=ppid [2]=pgrp ... [19]=starttime
  const afterComm = new Array<string>(22).fill("0");
  afterComm[0] = "S";
  afterComm[1] = String(ppid);
  afterComm[2] = String(pgrp);
  afterComm[19] = startTicks;
  fs.writeFileSync(path.join(pdir, "stat"), `${pid} (proc_${pid}) ${afterComm.join(" ")}\n`, "utf8");
  if (childPids) {
    const taskDir = path.join(pdir, "task", String(pid));
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "children"), childPids.join(" "), "utf8");
  }
}

describe("R14-02: Launcher descendant tracking seal order, Linux /proc seed identity & error degradation, Darwin track_err wiring, and non-ESRCH reap fail-closed", () => {
  it("verifies exact (pid, start_time) of EVERY Linux /proc seed BEFORE walking children, ignores recycled seed PIDs' unrelated children, and returns trackErr on unreadable /proc (A1 C2)", async () => {
    const modPath = path.resolve("src/execution/linux-custody.mjs");
    expect(fs.existsSync(modPath)).toBe(true);
    const mod = (await import(modPath)) as {
      scanLinuxDescendantsFromProcRoot: (
        procRoot: string,
        seeds: ReadonlyArray<{ readonly pid: number; readonly start_time: string }>,
        opts?: { readonly excludePids?: ReadonlySet<number> },
      ) => {
        readonly ok: boolean;
        readonly trackErr: boolean;
        readonly entries: ReadonlyArray<{ readonly pid: number; readonly pgid: number; readonly start_time: string }>;
      };
    };

    const procRoot = makeTempDir("cimedic-r14-02-proc-");
    // Root pid 1000 (live, matching start_time "5001") -> legitimate detached child 2000 ("5010") -> grandchild 2001 ("5020")
    writeFakeProcEntry(procRoot, 1000, 1, 1000, "5001", [2000]);
    writeFakeProcEntry(procRoot, 2000, 1000, 2000, "5010", [2001]);
    writeFakeProcEntry(procRoot, 2001, 2000, 2001, "5020");

    // Historical tracked pid 3000 had start_time "5005", EXITED, and OS recycled pid 3000 for UNRELATED process ("99999")
    // which spawned unrelated child 3001 ("100001")!
    writeFakeProcEntry(procRoot, 3000, 1, 3000, "99999", [3001]);
    writeFakeProcEntry(procRoot, 3001, 3000, 3001, "100001");

    const res = mod.scanLinuxDescendantsFromProcRoot(
      procRoot,
      [
        { pid: 1000, start_time: "5001" },
        { pid: 3000, start_time: "5005" }, // STALE recycled PID!
      ],
      { excludePids: new Set([1000]) },
    );
    expect(res.ok).toBe(true);
    expect(res.trackErr).toBe(false);
    const foundPids = res.entries.map((e) => e.pid).sort((a, b) => a - b);
    // MUST include genuine lineage (2000, 2001) and MUST NOT include recycled seed 3000's unrelated child 3001!
    expect(foundPids).toEqual([2000, 2001]);

    // Unreadable/missing /proc root MUST degrade with ok=false, trackErr=true (NEVER silent [])!
    const badRes = mod.scanLinuxDescendantsFromProcRoot(
      path.join(procRoot, "nonexistent-proc"),
      [{ pid: 1000, start_time: "5001" }],
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.trackErr).toBe(true);
    expect(badRes.entries).toEqual([]);
  });

  it("keeps descendant tracking active until ALL known descendants reach ESRCH before sealing drained, fails closed on non-ESRCH kill errors, and wires record_track_err on Darwin watcher probe errors (A2 #3, A2 Imp #1)", async () => {
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");

    // 1. Darwin custody watcher comment MUST NOT falsely claim NOTE_TRACK atomic tracking, and record_track_err MUST be wired!
    const pyStart = launcherSrc.indexOf("const DARWIN_CUSTODY_WATCHER_PY");
    const pyEnd = launcherSrc.indexOf("function resolvePythonBinary", pyStart);
    expect(pyStart).toBeGreaterThan(-1);
    expect(pyEnd).toBeGreaterThan(pyStart);
    const darwinHeaderAndBody = launcherSrc.slice(Math.max(0, pyStart - 600), pyEnd);
    expect(darwinHeaderAndBody).not.toContain("NOTE_TRACK");
    // Must have >= 3 real call sites invoking record_track_err(...) (not just def record_track_err!)
    const trackErrCalls = darwinHeaderAndBody.match(/\brecord_track_err\(/g) ?? [];
    expect(trackErrCalls.length).toBeGreaterThanOrEqual(4); // 1 def + >=3 call sites

    // 2. Seal order in reapTrackedDescendants: reap loop MUST execute BEFORE drainAndStopCustodyWatcher / stopAndSealLinuxCustody!
    const reapStart = launcherSrc.indexOf("async function reapTrackedDescendants(");
    const reapEnd = launcherSrc.indexOf("function cancelSigkillWatchdog", reapStart);
    expect(reapStart).toBeGreaterThan(-1);
    expect(reapEnd).toBeGreaterThan(reapStart);
    const reapBody = launcherSrc.slice(reapStart, reapEnd);
    const killIdx = reapBody.indexOf('process.kill(rec.pid, "SIGKILL")');
    const sealDarwinIdx = reapBody.indexOf("drainAndStopCustodyWatcher(");
    const sealLinuxIdx = reapBody.indexOf("stopAndSealLinuxCustody(");
    expect(killIdx).toBeGreaterThan(-1);
    expect(sealDarwinIdx).toBeGreaterThan(killIdx);
    expect(sealLinuxIdx).toBeGreaterThan(killIdx);

    // 3. Non-ESRCH kill error handling: helper MUST set confirmed=false when kill throws EPERM on a verified-live descendant!
    const modPath = path.resolve("src/execution/linux-custody.mjs");
    expect(fs.existsSync(modPath)).toBe(true);
    const mod = (await import(modPath)) as {
      classifyDescendantKillError: (
        err: unknown,
        pidStillAlive: boolean,
        liveStartMatchesOrUnknown: boolean,
      ) => { readonly confirmed: boolean };
    };
    expect(mod.classifyDescendantKillError({ code: "ESRCH" }, false, false)).toEqual({ confirmed: true });
    expect(mod.classifyDescendantKillError({ code: "EPERM" }, true, true)).toEqual({ confirmed: false });
    expect(mod.classifyDescendantKillError({ code: "EPERM" }, true, false)).toEqual({ confirmed: true });
    expect(mod.classifyDescendantKillError({ code: "EPERM" }, false, true)).toEqual({ confirmed: true });

    // 4. Real runtime end-to-end: detached { env: {} } child D1 forks late grandchild D2 ({ env: {} }) AFTER root exits;
    //    launcher keeps custody active through reap so BOTH D1 and D2 are reaped to kernel ESRCH before drained seals!
    const root = makeTempDir("cimedic-r14-02-latefork-");
    const dataDir = path.join(root, "data");
    const outboxId = "o_r14_02_latefork";
    const metaDir = path.join(dataDir, "workspaces", "t_r14_02", ".cimedic", outboxId);
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const d1PidFile = path.join(root, "d1.pid");
    const d2PidFile = path.join(root, "d2.pid");
    const d1Script = path.join(root, "d1.mjs");
    fs.writeFileSync(
      d1Script,
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(d1PidFile)}, String(process.pid), "utf8");`,
        // Spawn detached clean-env grandchild D2 immediately so custody must track multi-level detached tree
        'const d2 = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: {} });',
        `fs.writeFileSync(${JSON.stringify(d2PidFile)}, String(d2.pid), "utf8");`,
        "d2.unref();",
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8",
    );

    const rootScript = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      `const d1 = spawn(process.execPath, [${JSON.stringify(d1Script)}], { detached: true, stdio: "ignore", env: {} });`,
      "d1.unref();",
      `const dl = Date.now() + 3000; while (!fs.existsSync(${JSON.stringify(d2PidFile)}) && Date.now() < dl) {}`,
      "process.exit(0);",
    ].join("\n");

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r14_02_latefork",
      taskId: "t_r14_02",
      outboxId,
      role: "worker",
      command: process.execPath,
      args: ["-e", rootScript],
      workerTimeoutMs: 8000,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    await session.release();
    const exit = await session.wait();

    expect(fs.existsSync(d1PidFile)).toBe(true);
    expect(fs.existsSync(d2PidFile)).toBe(true);
    const d1Pid = Number(fs.readFileSync(d1PidFile, "utf8").trim());
    const d2Pid = Number(fs.readFileSync(d2PidFile, "utf8").trim());
    pidsToKill.push(d1Pid, d2Pid);

    expect(exit.groupEmptyConfirmed).toBe(true);
    expect(isPidAlive(d1Pid)).toBe(false);
    expect(isPidAlive(d2Pid)).toBe(false);
  }, 20_000);
});
