// R16-02 (Auditor 2 C1, Imp #1 / C6-STOP-01, C6-TR-09a/10a, D-3):
// 1. Linux `/proc` custody tracking MUST stay continuously active across `forceStopGroupBWithRetry`
//    (both L0 breach and grace-expiry branches — NEVER clearing custody polling before signalling),
//    and any `/proc` tracking gap MUST fail closed (`track_err`, NEVER sealing `drained`).
// 2. Already-exited zombies (`Z`/`X`/`x` on Linux, `SZOMB` on Darwin) MUST be excluded from BOTH
//    `hasAliveLinuxTrackedDescendant` (`linux-custody.mjs` / `launcher.js`) AND `ProcessControl.isPidAlive()`
//    (`process-control.ts`), so `kill(pid, 0)` on a zombie NEVER blocks drain confirmation.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProcessControl, type ProcessSystemOps } from "../../../src/execution/adapters/process/process-control.js";
import * as linuxCustody from "../../../src/execution/linux-custody.mjs";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function writeFakeProcStat(
  procRoot: string,
  pid: number,
  opts: { readonly ppid: number; readonly pgid: number; readonly state: string; readonly startTicks: string },
): void {
  const dir = path.join(procRoot, String(pid));
  fs.mkdirSync(dir, { recursive: true });
  // Fields after `(comm) `: [0]=state, [1]=ppid, [2]=pgrp, ..., [19]=starttime (22nd overall)
  const fields = [
    opts.state,
    String(opts.ppid),
    String(opts.pgid),
    "1",
    "0",
    "0",
    "0",
    "0",
    "0",
    "0",
    "0",
    "0",
    "0",
    "0",
    "0",
    "20",
    "0",
    "1",
    "0",
    opts.startTicks,
    "0",
    "0",
  ];
  fs.writeFileSync(path.join(dir, "stat"), `${pid} (worker) ${fields.join(" ")}\n`, "utf8");
}

afterEach(() => {
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      // Restore permissions in case a test chmodded a directory to 0o000
      fs.chmodSync(dir, 0o700);
    } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R16-02: Continuous Linux forceStop tracking & zombie (Z/SZOMB) exclusion in drain and ProcessControl.isPidAlive", () => {
  it("excludes Z/X zombies and recycled PIDs in hasAliveLinuxTrackedDescendantFromProcRoot while blocking on live S/R descendants (A2 Imp #1)", () => {
    const fn = (linuxCustody as unknown as {
      hasAliveLinuxTrackedDescendantFromProcRoot?: (
        procRoot: string,
        trackedList: ReadonlyArray<{ readonly pid: number; readonly start_time: string }>,
        opts?: { readonly excludePids?: Set<number>; readonly isPidAliveKernel?: (pid: number) => boolean },
      ) => boolean;
    }).hasAliveLinuxTrackedDescendantFromProcRoot;

    expect(typeof fn).toBe("function");

    const fakeProc = makeTempDir("cimedic-r16-02-proc-");
    // 1. Zombie descendant with matching start_time -> MUST be excluded (return false)!
    writeFakeProcStat(fakeProc, 31001, { ppid: 1, pgid: 31001, state: "Z", startTicks: "900111" });
    expect(fn!(fakeProc, [{ pid: 31001, start_time: "900111" }])).toBe(false);

    // 2. Dead state 'X' with matching start_time -> excluded (return false)
    writeFakeProcStat(fakeProc, 31002, { ppid: 1, pgid: 31002, state: "X", startTicks: "900222" });
    expect(fn!(fakeProc, [{ pid: 31002, start_time: "900222" }])).toBe(false);

    // 3. Recycled PID (alive 'S' but DIFFERENT start_time) -> excluded (return false)
    writeFakeProcStat(fakeProc, 31003, { ppid: 1, pgid: 31003, state: "S", startTicks: "999999" });
    expect(fn!(fakeProc, [{ pid: 31003, start_time: "900333" }])).toBe(false);

    // 4. Genuine live sleeping ('S') descendant with matching start_time -> MUST return true!
    writeFakeProcStat(fakeProc, 31004, { ppid: 1, pgid: 31004, state: "S", startTicks: "900444" });
    expect(fn!(fakeProc, [{ pid: 31004, start_time: "900444" }])).toBe(true);

    // 5. Missing /proc/<pid>/stat (already reaped) -> return false
    expect(fn!(fakeProc, [{ pid: 31099, start_time: "900999" }])).toBe(false);
  });

  it("linux-custody-watcher.mjs tracks descendants across fake /proc, seals drained when descendants become Z zombies, and fails closed on /proc tracking gap without sealing drained (A2 C1, Imp #1)", async () => {
    const root = makeTempDir("cimedic-r16-02-watcher-");
    const fakeProc = path.join(root, "proc");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t_lin", ".cimedic", "o_lin");
    fs.mkdirSync(fakeProc, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    const rootPid = 41010;
    const childPid = 41020;
    writeFakeProcStat(fakeProc, rootPid, { ppid: 1, pgid: rootPid, state: "S", startTicks: "55001" });
    writeFakeProcStat(fakeProc, childPid, { ppid: rootPid, pgid: childPid, state: "S", startTicks: "55002" });

    const watcherScript = path.resolve(process.cwd(), "src/execution/linux-custody-watcher.mjs");
    const descPath = path.join(metaDir, "descendants.jsonl");
    const hmacKey = randomBytes(32).toString("hex");

    // Subcase A: Live child blocks DRAIN ("undrained"); transitioning both root + child to 'Z' zombie seals "drained"!
    const watcher = spawn(
      process.execPath,
      [watcherScript, String(rootPid), "55001", dataDir, descPath, "o_lin", "99999", fakeProc],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    if (watcher.pid) pidsToKill.push(watcher.pid);

    const frames: Array<Record<string, unknown>> = [];
    let outBuf = "";
    watcher.stdout.setEncoding("utf8");
    watcher.stdout.on("data", (chunk: string) => {
      outBuf += chunk;
      while (true) {
        const nl = outBuf.indexOf("\n");
        if (nl === -1) break;
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        try {
          frames.push(JSON.parse(line) as Record<string, unknown>);
        } catch { /* ignore */ }
      }
    });

    watcher.stdin.write(`KEY ${hmacKey}\n`);
    const waitForFrame = async (pred: (f: Record<string, unknown>) => boolean, ms = 3000): Promise<Record<string, unknown>> => {
      const dl = Date.now() + ms;
      while (Date.now() < dl) {
        const found = frames.find(pred);
        if (found) return found;
        await new Promise<void>((r) => setTimeout(r, 15));
      }
      throw new Error(`timed out waiting for watcher frame; saw: ${JSON.stringify(frames)}`);
    };

    await waitForFrame((f) => f.type === "ready");
    await waitForFrame((f) => f.kind === "spawn" && f.pid === childPid);

    // While child is still 'S', DRAIN MUST reply "undrained" (NEVER sealing drained!)
    watcher.stdin.write("DRAIN\n");
    await waitForFrame((f) => f.type === "undrained");
    expect(fs.readFileSync(descPath, "utf8")).not.toContain('"kind":"drained"');

    // Now transition root + child to 'Z' zombie -> watcher MUST treat zombies as exited and seal "drained"!
    writeFakeProcStat(fakeProc, rootPid, { ppid: 1, pgid: rootPid, state: "Z", startTicks: "55001" });
    writeFakeProcStat(fakeProc, childPid, { ppid: 1, pgid: childPid, state: "Z", startTicks: "55002" });
    watcher.stdin.write("DRAIN\n");
    await waitForFrame((f) => f.type === "drained");
    expect(fs.readFileSync(descPath, "utf8")).toContain('"kind":"drained"');

    // Subcase B: `/proc` read failure (tracking gap) MUST emit `track_err` and NEVER seal `drained`!
    const descPathErr = path.join(metaDir, "descendants-err.jsonl");
    const fakeProcErr = path.join(root, "proc-err");
    fs.mkdirSync(fakeProcErr, { recursive: true });
    writeFakeProcStat(fakeProcErr, rootPid, { ppid: 1, pgid: rootPid, state: "S", startTicks: "55001" });

    const watcher2 = spawn(
      process.execPath,
      [watcherScript, String(rootPid), "55001", dataDir, descPathErr, "o_lin_err", "99999", fakeProcErr],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    if (watcher2.pid) pidsToKill.push(watcher2.pid);

    const frames2: Array<Record<string, unknown>> = [];
    let outBuf2 = "";
    watcher2.stdout.setEncoding("utf8");
    watcher2.stdout.on("data", (chunk: string) => {
      outBuf2 += chunk;
      while (true) {
        const nl = outBuf2.indexOf("\n");
        if (nl === -1) break;
        const line = outBuf2.slice(0, nl).trim();
        outBuf2 = outBuf2.slice(nl + 1);
        if (!line) continue;
        try {
          frames2.push(JSON.parse(line) as Record<string, unknown>);
        } catch { /* ignore */ }
      }
    });

    watcher2.stdin.write(`KEY ${hmacKey}\n`);
    const dl2 = Date.now() + 3000;
    while (!frames2.some((f) => f.type === "ready") && Date.now() < dl2) {
      await new Promise<void>((r) => setTimeout(r, 15));
    }
    expect(frames2.some((f) => f.type === "ready")).toBe(true);

    // Trigger tracking gap: make fakeProcErr unreadable (EACCES) or remove it!
    fs.rmSync(fakeProcErr, { recursive: true, force: true });
    const dlErr = Date.now() + 3000;
    while (!frames2.some((f) => f.kind === "track_err") && Date.now() < dlErr) {
      await new Promise<void>((r) => setTimeout(r, 15));
    }
    expect(frames2.some((f) => f.kind === "track_err")).toBe(true);
    watcher2.stdin.write("DRAIN\n");
    const dlUnd = Date.now() + 2000;
    while (!frames2.some((f) => f.type === "undrained") && Date.now() < dlUnd) {
      await new Promise<void>((r) => setTimeout(r, 15));
    }
    expect(frames2.some((f) => f.type === "undrained")).toBe(true);
    expect(fs.readFileSync(descPathErr, "utf8")).not.toContain('"kind":"drained"');
    watcher2.kill("SIGKILL");
  }, 15_000);

  it("forceStopGroupBWithRetry keeps custody polling active (keepCustodyPoll: true) and launcher hasAliveLinuxTrackedDescendant delegates to zombie-excluding helper (A2 C1, Imp #1)", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), "src/execution/launcher.js"), "utf8");
    const fnStart = src.indexOf("function forceStopGroupBWithRetry(");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("const L0_BREACH_SLOT_BYTES", fnStart);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = src.slice(fnStart, fnEnd);
    expect(body).toContain("keepCustodyPoll: true");

    const hasAliveStart = src.indexOf("function hasAliveLinuxTrackedDescendant(");
    expect(hasAliveStart).toBeGreaterThan(-1);
    const hasAliveEnd = src.indexOf("async function stopAndSealLinuxCustody(", hasAliveStart);
    expect(hasAliveEnd).toBeGreaterThan(hasAliveStart);
    const hasAliveBody = src.slice(hasAliveStart, hasAliveEnd);
    expect(hasAliveBody).toContain("hasAliveLinuxTrackedDescendantFromProcRoot");
  });

  it("ProcessControl.isPidAlive(pid) returns false for a real OS zombie (Z/SZOMB) even when kill(pid, 0) succeeds, and honors Linux zombie detection (A2 Imp #1)", async () => {
    // Subcase A: Create a REAL OS zombie child using Python os.fork() where parent sleeps without waitpid()
    const pyCode = [
      "import os, sys, time",
      "cid = os.fork()",
      "if cid == 0:",
      "    os._exit(0)",
      "print(cid, flush=True)",
      "time.sleep(10)",
    ].join("\n");
    const parent = spawn("/usr/bin/python3", ["-c", pyCode], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
    });
    if (parent.pid) pidsToKill.push(parent.pid);

    let out = "";
    const zombiePid = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for zombie pid")), 3000);
      parent.stdout.setEncoding("utf8");
      parent.stdout.on("data", (chunk: string) => {
        out += chunk;
        const nl = out.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          resolve(Number(out.slice(0, nl).trim()));
        }
      });
    });
    expect(Number.isInteger(zombiePid) && zombiePid > 1).toBe(true);
    // Give child 80ms to execute os._exit(0) and enter Z/SZOMB state
    await new Promise<void>((r) => setTimeout(r, 100));

    // Confirm raw kernel kill(zombiePid, 0) STILL succeeds (proving it really is a zombie in kernel proc table!)
    let rawKill0Succeeded = false;
    try {
      process.kill(zombiePid, 0);
      rawKill0Succeeded = true;
    } catch {
      rawKill0Succeeded = false;
    }
    expect(rawKill0Succeeded).toBe(true);

    // Real createProcessControl().isPidAlive(zombiePid) MUST exclude the zombie and return false!
    const pc = createProcessControl();
    expect(await pc.isPidAlive!(zombiePid)).toBe(false);

    // And the live sleeping parent MUST still report isPidAlive === true!
    expect(await pc.isPidAlive!(parent.pid!)).toBe(true);
    parent.kill("SIGKILL");

    // Subcase B: Injected Linux ops with zombie probe returns false for zombie and true for live process
    const fakeOps: ProcessSystemOps & {
      killPid?: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => void;
      isPidZombie?: (pid: number) => Promise<boolean> | boolean;
    } = {
      platform: "linux",
      async runPs() { return "  PID  PGID STARTED TIME RSS COMMAND\n"; },
      async readProcEnv() { return { ok: false, vanished: true }; },
      killGroup() {},
      killPid(pid) {
        if (pid === 70003) {
          const e = new Error("ESRCH") as NodeJS.ErrnoException;
          e.code = "ESRCH";
          throw e;
        }
      },
      isPidZombie(pid) {
        return pid === 70001;
      },
    };
    const fakePc = createProcessControl(fakeOps);
    expect(await fakePc.isPidAlive!(70001)).toBe(false); // zombie -> false
    expect(await fakePc.isPidAlive!(70002)).toBe(true);  // live non-zombie -> true
    expect(await fakePc.isPidAlive!(70003)).toBe(false); // ESRCH -> false
  }, 15_000);
});
