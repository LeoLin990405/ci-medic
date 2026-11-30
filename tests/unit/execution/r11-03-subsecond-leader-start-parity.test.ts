// R11-03 (Auditor 1 #3 / Auditor 2 #6 / D-3, C6-STOP-01, R45a, R45b, H-18 S9):
// Unified sub-second start-time identity parity across preflightSandbox, launcher.js, watchdog.mjs,
// and stop-group-b.ts:
// 1. launcher.js MUST abort BEFORE writing launcher.json / worker.pid / notified / go when sub-second
//    start identity cannot be obtained (ZERO silent degradation to 1-second /bin/ps lstart).
// 2. watchdog.mjs MUST verify exact sub-second leader_start (ZERO +/- 1s lstart tolerance): rejects
//    coarse lstart, rejects same-second different-microsecond start, and fails closed when probe fails,
//    while still killing cleanly on exact sub-second match.
// 3. preflightSandbox, launcher.js, watchdog.mjs, and stopAndConfirmGroupB share the exact same
//    sub-second identity rule.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createProcessControl,
  preflightSandbox,
  readLifecycleFromDir,
} from "../../../src/execution/index.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";
import {
  LauncherStartFailedError,
  startLauncher,
  type LauncherSession,
} from "../../../src/execution/adapters/process/launcher-client.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";

const tmpDirs: string[] = [];
const pgidsToKill: number[] = [];
const sessionsToClean: LauncherSession[] = [];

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
    return Boolean((err as { code?: string }).code === "EPERM");
  }
}

afterEach(() => {
  for (const s of sessionsToClean.splice(0)) {
    try {
      s.killLauncherHard();
    } catch {
      // ignore
    }
  }
  for (const pgid of pgidsToKill.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // already gone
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

describe("R11-03: Unified sub-second leader_start identity parity across preflight, launcher, watchdog, and recovery", () => {
  it("aborts launcher.js BEFORE writing launcher.json / worker.pid / notified / go when sub-second start identity cannot be read (A1 #3, A2 #6)", async () => {
    const root = makeTempDir("cimedic-r11-03-launch-");
    const dataDir = path.join(root, "data");
    const metaInit = path.join(dataDir, "workspaces", "t_init", ".cimedic", "o_init");
    const treeInit = path.join(dataDir, "workspaces", "t_init", "tree");
    const tempInit = path.join(dataDir, "workspaces", "t_init", "tmp");
    fs.mkdirSync(metaInit, { recursive: true });
    fs.mkdirSync(treeInit, { recursive: true });
    fs.mkdirSync(tempInit, { recursive: true });

    const brokenPy = path.join(root, "broken-python3");
    fs.writeFileSync(brokenPy, "#!/bin/sh\nexit 1\n", { mode: 0o700 });

    // 1. preflightSandbox MUST fail closed when configured pythonBinary cannot read sub-second identity
    const pfBad = preflightSandbox("worktree", { dataDir, pythonBinary: brokenPy });
    expect(pfBad.ok).toBe(false);

    if (process.platform !== "darwin") {
      // On Linux, /proc/<pid>/stat provides native sub-second ticks; verify preflightSandbox succeeds cleanly
      const pfOk = preflightSandbox("worktree", { dataDir });
      expect(pfOk.ok).toBe(true);
      return;
    }

    // 2. macOS init phase: broken pythonBinary MUST abort launcher BEFORE writing launcher.json (NO fallback to 1s ps lstart!)
    const initSentinel = path.join(root, "init-ran.sentinel");
    await expect(
      startLauncher({
        dataDir,
        metaDir: metaInit,
        treeDir: treeInit,
        tempDir: tempInit,
        goalId: "g_r11_03_init",
        taskId: "t_init",
        outboxId: "o_init",
        role: "worker",
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(initSentinel)}, "RAN")`],
        pythonBinary: brokenPy,
        useSeatbelt: false,
      }),
    ).rejects.toThrow();

    expect(fs.existsSync(path.join(metaInit, "launcher.json"))).toBe(false);
    expect(fs.existsSync(path.join(metaInit, "worker.pid"))).toBe(false);
    expect(fs.existsSync(initSentinel)).toBe(false);
    expect(readLifecycleFromDir(dataDir, "g_r11_03_init").filter((r) => r.kind === "notified")).toHaveLength(0);

    // 3. macOS release phase: stateful pythonBinary succeeds on call 1 (launcher_start at init),
    //    then fails on call 2 (leader_start at release) -> MUST abort BEFORE writing worker.pid, notified, or go!
    const counterFile = path.join(root, "py-calls.count");
    const statefulPy = path.join(root, "stateful-python3");
    const realPy = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "/usr/local/bin/python3";
    fs.writeFileSync(
      statefulPy,
      [
        "#!/bin/sh",
        `n=0`,
        `if [ -f ${JSON.stringify(counterFile)} ]; then n=$(cat ${JSON.stringify(counterFile)}); fi`,
        `n=$((n + 1))`,
        `echo "$n" > ${JSON.stringify(counterFile)}`,
        `if [ "$n" -eq 1 ]; then exec ${realPy} "$@"; fi`,
        `exit 1`,
        "",
      ].join("\n"),
      { mode: 0o700 },
    );

    const metaRel = path.join(dataDir, "workspaces", "t_rel", ".cimedic", "o_rel");
    const treeRel = path.join(dataDir, "workspaces", "t_rel", "tree");
    const tempRel = path.join(dataDir, "workspaces", "t_rel", "tmp");
    fs.mkdirSync(metaRel, { recursive: true });
    fs.mkdirSync(treeRel, { recursive: true });
    fs.mkdirSync(tempRel, { recursive: true });
    const relSentinel = path.join(root, "rel-ran.sentinel");

    const session = await startLauncher({
      dataDir,
      metaDir: metaRel,
      treeDir: treeRel,
      tempDir: tempRel,
      goalId: "g_r11_03_rel",
      taskId: "t_rel",
      outboxId: "o_rel",
      role: "worker",
      command: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(relSentinel)}, "RAN")`],
      pythonBinary: statefulPy,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    await expect(session.release()).rejects.toThrow(LauncherStartFailedError);
    expect(fs.existsSync(relSentinel)).toBe(false);
    expect(fs.existsSync(path.join(metaRel, "worker.pid"))).toBe(false);
    const relRows = readLifecycleFromDir(dataDir, "g_r11_03_rel");
    expect(relRows.filter((r) => r.kind === "notified")).toHaveLength(0);
    expect(relRows.filter((r) => r.kind === "start")).toHaveLength(0);
  }, 15_000);

  it("watchdog.mjs and stopAndConfirmGroupB enforce EXACT sub-second leader_start parity with zero +/-1s tolerance (A1 #3, A2 #6)", async () => {
    const root = makeTempDir("cimedic-r11-03-wd-");
    const watchdogPath = path.resolve("src/execution/watchdog.mjs");
    const lifecyclePath = path.join(root, "lifecycle.jsonl");
    const outboxId = "o_r11_03_wd_exact";

    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
    });
    const childPgid = child.pid!;
    pgidsToKill.push(childPgid);
    await new Promise((r) => setTimeout(r, 80));
    expect(isGroupAlive(childPgid)).toBe(true);

    const ops = createDefaultSystemOps();
    const actualStart = (await ops.readProcStartTime?.(childPgid)) ?? "";
    expect(actualStart.length).toBeGreaterThan(0);

    // Construct a SAME-SECOND but DIFFERENT-SUBSECOND token (within the exact same wall-clock second!)
    let sameSecondWrongSubsec: string;
    if (process.platform === "darwin") {
      const m = /^(\d+)\.(\d{6})$/.exec(actualStart);
      expect(m).not.toBeNull();
      const sec = m![1]!;
      const usec = Number(m![2]!);
      const wrongUsec = (usec + 1234) % 1_000_000;
      sameSecondWrongSubsec = `${sec}.${String(wrongUsec).padStart(6, "0")}`;
    } else {
      sameSecondWrongSubsec = String(Number(actualStart) + 1);
    }
    expect(sameSecondWrongSubsec).not.toBe(actualStart);

    const pastEpoch = String((Date.now() - 1000) / 1000);
    const rowTemplate = JSON.stringify({
      kind: "signal",
      role: "worker",
      goal_id: "g_r11_03_wd",
      task_id: "t_wd",
      outbox_id: outboxId,
      pgid: childPgid,
      signal: "SIGKILL",
      source: "supervisor",
    });

    // Subcase A: Same-second different-microsecond start MUST NOT kill target (NO +/-1s tolerance!)
    const resWrongSubsec = spawnSync(
      process.execPath,
      [watchdogPath, pastEpoch, String(childPgid), outboxId, sameSecondWrongSubsec, lifecyclePath, rowTemplate, "0", "-1", ""],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(resWrongSubsec.status).toBe(0);
    expect(isGroupAlive(childPgid)).toBe(true);
    expect(fs.existsSync(lifecyclePath)).toBe(false);

    // Subcase B: Coarse 1-second ps lstart token MUST NOT kill target
    const coarseLstart = new Date().toUTCString().replace(" GMT", "").replace(",", "");
    const resCoarse = spawnSync(
      process.execPath,
      [watchdogPath, pastEpoch, String(childPgid), outboxId, coarseLstart, lifecyclePath, rowTemplate, "0", "-1", ""],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(resCoarse.status).toBe(0);
    expect(isGroupAlive(childPgid)).toBe(true);
    expect(fs.existsSync(lifecyclePath)).toBe(false);

    // Subcase C: On macOS, unavailable/broken sub-second probe MUST fail closed (ZERO signals!)
    if (process.platform === "darwin") {
      const brokenPy = path.join(root, "no-such-python3");
      const resBrokenProbe = spawnSync(
        process.execPath,
        [watchdogPath, pastEpoch, String(childPgid), outboxId, actualStart, lifecyclePath, rowTemplate, "0", "-1", brokenPy],
        { encoding: "utf8", timeout: 5000 },
      );
      expect(resBrokenProbe.status).toBe(0);
      expect(isGroupAlive(childPgid)).toBe(true);
      expect(fs.existsSync(lifecyclePath)).toBe(false);
    }

    // Subcase D: Recovery stopAndConfirmGroupB MUST agree identically on same-second mismatch (unconfirmed, target stays alive!)
    const pc = createProcessControl();
    const recMismatch = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId,
      pidRecord: {
        pgid_B: childPgid,
        leader_pid: childPgid,
        leader_start: sameSecondWrongSubsec,
        outbox_id: outboxId,
      },
      launcherRecord: null,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 400,
    });
    expect(recMismatch.confirmedGone).toBe(false);
    expect(isGroupAlive(childPgid)).toBe(true);

    // Subcase E: Positive control — EXACT sub-second leader_start kills Group B cleanly and records SIGKILL!
    const resExact = spawnSync(
      process.execPath,
      [watchdogPath, pastEpoch, String(childPgid), outboxId, actualStart, lifecyclePath, rowTemplate, "0", "-1", ""],
      { encoding: "utf8", timeout: 5000 },
    );
    expect(resExact.status).toBe(0);
    const deadDl = Date.now() + 2000;
    while (isGroupAlive(childPgid) && Date.now() < deadDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(isGroupAlive(childPgid)).toBe(false);
    expect(fs.existsSync(lifecyclePath)).toBe(true);
    const written = fs.readFileSync(lifecyclePath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { signal?: string });
    expect(written.some((r) => r.signal === "SIGKILL")).toBe(true);
  }, 15_000);

  it("launcher.js and watchdog.mjs eliminate 1-second lstart tolerance and /bin/ps lstart fallback completely (A1 #3, A2 #6)", () => {
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    const watchdogSrc = fs.readFileSync(path.resolve("src/execution/watchdog.mjs"), "utf8");
    expect(launcherSrc).not.toContain("lstartMatchesExpectedInLauncher");
    expect(watchdogSrc).not.toContain("lstartMatchesExpected");
    expect(watchdogSrc).not.toContain('"-o", "pid,lstart,command"');
  });
});
