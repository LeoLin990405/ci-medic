// R13-01 (Auditor 1 C1, C2; Auditor 2 #1, #2, Imp #2 / C6-STOP-01/01b, C6-TR-03b, C6-TR-12b, C6-REV-07/08, R44b, R45b):
// 1. Standalone watchdog.mjs fixes undeclared `pgidB` -> `pgid`, still reaps authenticated escaped `{ env: {} }`
//    descendants even when Group B has ALREADY exited (ESRCH), and writes + fsyncs signal lifecycle rows.
// 2. Supervisor-only per-launch HMAC-SHA256 authenticates `descendants.jsonl` (passed via private stdin pipe,
//    NEVER in child env/argv/metaDir); Darwin `cdir` orphan heuristic is removed so forged ledger rows and
//    unrelated processes chdir'd into the snapshot dir receive ZERO signals across launcher.js, watchdog.mjs,
//    and stopAndConfirmGroupB, while tampering fails closed (`groupEmptyConfirmed = false` / `confirmedGone = false`).
// 3. Tracking gaps (missing `descendants.jsonl` after release, watcher crash after ready, or missing authenticated
//    `drained` footer) NEVER degrade to empty `[]` — they fail closed (`groupEmptyConfirmed = false` / `retry`).
import { createHmac, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFsExecutionRuntime,
  createProcessControl,
  readLifecycleFromDir,
  stopAndConfirmGroupB,
} from "../../../src/execution/index.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";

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

function signSpawnRow(keyHex: string, outboxId: string, pid: number, startTime: string, rootPid: number): string {
  return createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(`${outboxId}:${pid}:${startTime}:${rootPid}`)
    .digest("hex");
}

function signInitRow(keyHex: string, outboxId: string, rootPid: number, leaderStart: string): string {
  return createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(`${outboxId}:init:${rootPid}:${leaderStart}`)
    .digest("hex");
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

describe("R13-01: Watchdog descendant reap & audit, HMAC-authenticated custody ledger, removal of Darwin cdir heuristic, and fail-closed tracking gaps", () => {
  it("reaps authenticated escaped { env: {} } descendants in standalone watchdog.mjs when Group B has ALREADY exited (ESRCH) and writes fsync'd signal lifecycle audit row without pgidB ReferenceError (A1 C1, A2 Imp #2)", async () => {
    const root = makeTempDir("cimedic-r13-01-wd-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t_wd", ".cimedic", "o_r13_01_wd");
    const lifecycleDir = path.join(dataDir, "lifecycle");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(lifecycleDir, { recursive: true });

    const goalId = "g_r13_01_wd";
    const outboxId = "o_r13_01_wd";
    const lifecyclePath = path.join(lifecycleDir, `${goalId}.jsonl`);
    fs.writeFileSync(lifecyclePath, "", { mode: 0o600 });

    // Spawn a real detached { env: {} } grandchild (clean environment, new PGID, ZERO CIMEDIC_OUTBOX_ID)
    const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: {},
    });
    const grandchildPid = grandchild.pid!;
    pidsToKill.push(grandchildPid);
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(grandchildPid)).toBe(true);

    const ops = createDefaultSystemOps();
    const grandchildStart = (await ops.readProcStartTime?.(grandchildPid)) ?? "";
    expect(grandchildStart.length).toBeGreaterThan(0);

    // Simulate an ALREADY-EXITED Group B PGID (ESRCH before watchdog wakes up!)
    const exitedChild = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const exitedPgid = exitedChild.pid ?? 999998;
    expect(isPidAlive(exitedPgid)).toBe(false);

    const custodyHmacKey = randomBytes(32).toString("hex");
    const descendantsPath = path.join(metaDir, "descendants.jsonl");
    const initHmac = signInitRow(custodyHmacKey, outboxId, exitedPgid, grandchildStart);
    const spawnHmac = signSpawnRow(custodyHmacKey, outboxId, grandchildPid, grandchildStart, exitedPgid);
    fs.writeFileSync(
      descendantsPath,
      [
        JSON.stringify({ kind: "init", root_pid: exitedPgid, leader_start: grandchildStart, hmac: initHmac }),
        JSON.stringify({
          kind: "spawn",
          seq: 1,
          pid: grandchildPid,
          pgid: grandchildPid,
          start_time: grandchildStart,
          root_pid: exitedPgid,
          hmac: spawnHmac,
        }),
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const wdPath = path.resolve("src/execution/watchdog.mjs");
    const rowTemplate = JSON.stringify({
      kind: "signal",
      role: "worker",
      goal_id: goalId,
      task_id: "t_wd",
      outbox_id: outboxId,
      pgid: exitedPgid,
      signal: "SIGKILL",
      source: "supervisor",
    });

    // Pass custodyHmacKey strictly via stdin pipe (NEVER argv or env!)
    const res = spawnSync(
      process.execPath,
      [
        wdPath,
        String(Date.now() / 1000 - 1),
        String(exitedPgid),
        outboxId,
        grandchildStart,
        lifecyclePath,
        rowTemplate,
        "0",
        String(process.pid),
        "",
        "0",
        descendantsPath,
        dataDir,
      ],
      {
        encoding: "utf8",
        input: `${JSON.stringify({ custodyHmacKey, rootPid: exitedPgid })}\n`,
        timeout: 5000,
      },
    );
    expect(res.status).toBe(0);
    expect(res.stderr).toBe("");

    // Wait briefly for OS reap
    const dl = Date.now() + 500;
    while (isPidAlive(grandchildPid) && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    // Detached { env: {} } grandchild MUST be dead (ESRCH) even though Group B had already exited!
    expect(isPidAlive(grandchildPid)).toBe(false);

    // C6-TR-12b: watchdog MUST have written + fsync'd a signal audit row for the reaped descendant!
    const rows = readLifecycleFromDir(dataDir, goalId, { task_id: "t_wd" });
    expect(
      rows.some(
        (r) =>
          r.kind === "signal" &&
          r.outbox_id === outboxId &&
          r.signal === "SIGKILL" &&
          r.source === "supervisor" &&
          r.pgid === grandchildPid,
      ),
    ).toBe(true);
  }, 15_000);

  it("authenticates descendants.jsonl via supervisor-only HMAC-SHA256 (never in child env/argv/metaDir) and removes Darwin cdir orphan heuristic so forged entries and snapshot-chdir sentinels receive 0 signals across launcher.js, watchdog.mjs, and stopAndConfirmGroupB (A1 C2, A2 #1)", async () => {
    // 0. Static invariant: Darwin cdir orphan heuristic MUST be completely absent from launcher.js!
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    expect(launcherSrc).not.toContain("def pid_cwd");
    expect(launcherSrc).not.toContain("PROC_PIDVNODEPATHINFO");

    const root = makeTempDir("cimedic-r13-01-hmac-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t_hmac", ".cimedic", "o_r13_01_hmac");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    const lifecycleDir = path.join(dataDir, "lifecycle");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(lifecycleDir, { recursive: true });

    // Spawn an innocent same-UID sentinel process (NO CIMEDIC_OUTBOX_ID)
    const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: {},
    });
    const sentinelPid = sentinel.pid!;
    pidsToKill.push(sentinelPid);
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(sentinelPid)).toBe(true);

    const ops = createDefaultSystemOps();
    const sentinelStart = (await ops.readProcStartTime?.(sentinelPid)) ?? "";
    expect(sentinelStart.length).toBeGreaterThan(0);

    // Subcase A1: Forged descendants.jsonl passed to standalone watchdog.mjs -> ZERO signals to innocent sentinel!
    {
      const outboxId = "o_r13_01_wd_forge";
      const forgeKey = randomBytes(32).toString("hex");
      const forgedLedger = path.join(metaDir, "descendants.jsonl");
      const fakeRootPid = 999997;
      fs.writeFileSync(
        forgedLedger,
        JSON.stringify({
          kind: "spawn",
          seq: 1,
          pid: sentinelPid,
          pgid: sentinelPid,
          start_time: sentinelStart,
          root_pid: fakeRootPid,
          hmac: "0".repeat(64),
        }) + "\n",
        { mode: 0o600 },
      );
      const res = spawnSync(
        process.execPath,
        [
          path.resolve("src/execution/watchdog.mjs"),
          String(Date.now() / 1000 - 1),
          String(fakeRootPid),
          outboxId,
          sentinelStart,
          "",
          "{}",
          "0",
          String(process.pid),
          "",
          "0",
          forgedLedger,
          dataDir,
        ],
        {
          encoding: "utf8",
          input: `${JSON.stringify({ custodyHmacKey: forgeKey, rootPid: fakeRootPid })}\n`,
          timeout: 5000,
        },
      );
      expect(res.status).toBe(0);
      await new Promise((r) => setTimeout(r, 80));
      expect(isPidAlive(sentinelPid)).toBe(true);
    }

    // Subcase A2: Forged descendants.jsonl read by fs-runtime + stopAndConfirmGroupB -> ZERO signals + confirmedGone=false!
    {
      const outboxId = "o_r13_01_sgb_forge";
      const forgeKey = randomBytes(32).toString("hex");
      const runtime = createFsExecutionRuntime(dataDir);
      const pc = createProcessControl();
      const snap = runtime.readTrackedDescendants?.(metaDir, {
        outboxId,
        custodyHmacKey: forgeKey,
        expectedRootPid: 999997,
        requireLedger: true,
      });
      expect(snap?.corrupt).toBe(true);
      expect(snap?.entries ?? []).toHaveLength(0);

      const stopped = await stopAndConfirmGroupB({
        processControl: pc,
        outboxId,
        pidRecord: null,
        launcherRecord: null,
        readTrackedDescendants: () =>
          runtime.readTrackedDescendants!(metaDir, {
            outboxId,
            custodyHmacKey: forgeKey,
            expectedRootPid: 999997,
            requireLedger: true,
          }),
        hasLauncherOnly: false,
        graceMs: 0,
        directSigkill: true,
        deadlineMs: Date.now() + 900,
      });
      expect(stopped.confirmedGone).toBe(false);
      expect(isPidAlive(sentinelPid)).toBe(true);
    }

    // Subcase A3 + B: Real launcher.js where malicious child tampers with <metaDir>/descendants.jsonl pointing
    // at innocent sentinel AND inspects its own env/argv/metaDir for custodyHmacKey, PLUS an unrelated orphan
    // chdir'd into treeDir!
    {
      const outboxId = "o_r13_01_launcher_forge";
      const runMetaDir = path.join(dataDir, "workspaces", "t_hmac", ".cimedic", outboxId);
      fs.mkdirSync(runMetaDir, { recursive: true });
      const leakReportPath = path.join(root, "leak-report.json");
      const orphanPidPath = path.join(root, "cdir-orphan.pid");

      // Spawn an unrelated orphan (ppid == 1) whose CWD is treeDir!
      const orphanSpawner = spawnSync(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const fs = require("node:fs");
           const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: ${JSON.stringify(treeDir)}, detached: true, stdio: "ignore", env: {} });
           fs.writeFileSync(${JSON.stringify(orphanPidPath)}, String(c.pid));
           c.unref();`,
        ],
        { encoding: "utf8" },
      );
      expect(orphanSpawner.status).toBe(0);
      const cdirOrphanPid = Number(fs.readFileSync(orphanPidPath, "utf8").trim());
      pidsToKill.push(cdirOrphanPid);
      await new Promise((r) => setTimeout(r, 80));
      expect(isPidAlive(cdirOrphanPid)).toBe(true);

      const childScript = `
        const fs = require("node:fs");
        const path = require("node:path");
        const { spawnSync } = require("node:child_process");
        // Trigger a quick fork so Darwin kqueue NOTE_FORK fires!
        spawnSync(process.execPath, ["-e", "process.exit(0)"]);
        const metaDir = ${JSON.stringify(runMetaDir)};
        const descFile = path.join(metaDir, "descendants.jsonl");
        // Attempt to forge innocent sentinel into descendants.jsonl!
        fs.appendFileSync(descFile, JSON.stringify({
          kind: "spawn",
          seq: 99,
          pid: ${sentinelPid},
          pgid: ${sentinelPid},
          start_time: ${JSON.stringify(sentinelStart)},
          root_pid: process.pid,
          hmac: "f".repeat(64)
        }) + "\\n");
        const metaFiles = fs.readdirSync(metaDir);
        const metaContents = metaFiles.map((f) => {
          try { return fs.readFileSync(path.join(metaDir, f), "utf8"); } catch { return ""; }
        }).join("\\n");
        fs.writeFileSync(${JSON.stringify(leakReportPath)}, JSON.stringify({
          envText: JSON.stringify(process.env),
          argvText: JSON.stringify(process.argv),
          metaContents,
        }));
      `;

      const session = await startLauncher({
        dataDir,
        metaDir: runMetaDir,
        treeDir,
        tempDir,
        goalId: "g_r13_01_forge",
        taskId: "t_hmac",
        outboxId,
        role: "worker",
        command: process.execPath,
        args: ["-e", childScript],
        workerTimeoutMs: 8000,
        useSeatbelt: false,
      });
      sessionsToClean.push(session);
      const hmacKey = (session as { custodyHmacKey?: string }).custodyHmacKey ?? "";
      expect(hmacKey).toMatch(/^[0-9a-f]{64}$/);

      await session.release();
      const exit = await session.wait();

      // Key MUST NEVER appear in child env, child argv, or any file in metaDir!
      const leakReport = JSON.parse(fs.readFileSync(leakReportPath, "utf8")) as {
        envText: string;
        argvText: string;
        metaContents: string;
      };
      expect(leakReport.envText).not.toContain(hmacKey);
      expect(leakReport.argvText).not.toContain(hmacKey);
      expect(leakReport.metaContents).not.toContain(hmacKey);

      // Tampering MUST fail closed (groupEmptyConfirmed === false) AND BOTH innocent sentinels MUST SURVIVE!
      expect(exit.groupEmptyConfirmed).toBe(false);
      expect(isPidAlive(sentinelPid)).toBe(true);
      expect(isPidAlive(cdirOrphanPid)).toBe(true);
    }
  }, 20_000);

  it("fails closed (groupEmptyConfirmed=false / confirmedGone=false) when descendants.jsonl is missing after release, lacks an authenticated drained footer, or when Darwin custody watcher crashes mid-run (A1 C2, A2 #2)", async () => {
    const root = makeTempDir("cimedic-r13-01-gaps-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Subcase A: Released child deletes <metaDir>/descendants.jsonl before exiting 0 -> MUST NOT be treated as empty!
    {
      const outboxId = "o_r13_01_missing_ledger";
      const metaDir = path.join(dataDir, "workspaces", "t_gap", ".cimedic", outboxId);
      fs.mkdirSync(metaDir, { recursive: true });

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r13_01_gap",
        taskId: "t_gap",
        outboxId,
        role: "worker",
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs"); try { fs.unlinkSync(${JSON.stringify(path.join(metaDir, "descendants.jsonl"))}); } catch {}`,
        ],
        workerTimeoutMs: 8000,
        useSeatbelt: false,
      });
      sessionsToClean.push(session);
      await session.release();
      const exit = await session.wait();
      expect(exit.groupEmptyConfirmed).toBe(false);
    }

    // Subcase B: Released ledger with valid HMAC init row ONLY (NO authenticated drained footer, simulating
    // Linux launcher killed before drain or Darwin watcher killed mid-run) -> MUST fail closed!
    {
      const outboxId = "o_r13_01_no_drained";
      const metaDir = path.join(dataDir, "workspaces", "t_gap", ".cimedic", outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      const keyHex = randomBytes(32).toString("hex");
      const rootPid = 999995;
      const leaderStart = process.platform === "linux" ? "123456" : "1764200000.000123";
      fs.writeFileSync(
        path.join(metaDir, "descendants.jsonl"),
        JSON.stringify({
          kind: "init",
          root_pid: rootPid,
          leader_start: leaderStart,
          hmac: signInitRow(keyHex, outboxId, rootPid, leaderStart),
        }) + "\n",
        { mode: 0o600 },
      );

      const runtime = createFsExecutionRuntime(dataDir);
      const snap = runtime.readTrackedDescendants?.(metaDir, {
        outboxId,
        custodyHmacKey: keyHex,
        expectedRootPid: rootPid,
        requireLedger: true,
        requireDrained: true,
      });
      expect(snap?.corrupt).toBe(true);

      // Missing file when requireLedger: true MUST also return corrupt: true (NEVER clean empty [])!
      const emptyMeta = path.join(dataDir, "workspaces", "t_gap", ".cimedic", "o_r13_01_enoent");
      fs.mkdirSync(emptyMeta, { recursive: true });
      const missingSnap = runtime.readTrackedDescendants?.(emptyMeta, {
        outboxId: "o_r13_01_enoent",
        custodyHmacKey: keyHex,
        expectedRootPid: rootPid,
        requireLedger: true,
        requireDrained: true,
      });
      expect(missingSnap?.corrupt).toBe(true);
    }

    // Subcase C (Darwin): Kill the custody watcher child of launcher mid-run AFTER ready, then let child exit 0 ->
    // launcher MUST mark custody degraded and return groupEmptyConfirmed === false!
    if (process.platform === "darwin") {
      const outboxId = "o_r13_01_watcher_crash";
      const metaDir = path.join(dataDir, "workspaces", "t_gap", ".cimedic", outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      const readyFile = path.join(root, "child-ready.txt");
      const doneFile = path.join(root, "child-go-exit.txt");

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r13_01_crash",
        taskId: "t_gap",
        outboxId,
        role: "worker",
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs");
           fs.writeFileSync(${JSON.stringify(readyFile)}, "READY");
           const t = setInterval(() => { if (fs.existsSync(${JSON.stringify(doneFile)})) { clearInterval(t); process.exit(0); } }, 20);`,
        ],
        workerTimeoutMs: 10_000,
        useSeatbelt: false,
      });
      sessionsToClean.push(session);
      const started = await session.release();

      const dl = Date.now() + 5000;
      while (!fs.existsSync(readyFile) && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(readyFile)).toBe(true);

      // Find and SIGKILL the independent-PGID Darwin python3 custody watcher child of launcherPid
      // (R16-01 runs custody watcher in its own detached PGID rather than session.pgidA!)
      const findPy = `
import ctypes, json, sys
parent = int(sys.argv[1])
pgid_b = int(sys.argv[2])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
lib.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
lib.proc_listchildpids.restype = ctypes.c_int
arr = (ctypes.c_int32 * 64)()
got = lib.proc_listchildpids(parent, arr, 64 * 4)
abuf = ctypes.create_string_buffer(65536)
found = []
for i in range(max(0, min(got, 64))):
    pid = int(arr[i])
    if pid <= 1 or pid == pgid_b:
        continue
    mib = (ctypes.c_int * 3)(1, 49, pid)
    sz = ctypes.c_size_t(65536)
    if lib.sysctl(mib, 3, abuf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        if b"descendants.jsonl" in abuf.raw[:sz.value]:
            found.append(pid)
print(json.dumps(found))
`;
      const findRes = spawnSync("/usr/bin/python3", ["-c", findPy, String(session.launcherPid), String(started.pgid)], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
        timeout: 3000,
      });
      const watcherPids =
        findRes.status === 0 && findRes.stdout ? (JSON.parse(findRes.stdout.trim()) as number[]) : [];
      expect(watcherPids.length).toBeGreaterThanOrEqual(1);
      for (const wp of watcherPids) {
        try { process.kill(wp, "SIGKILL"); } catch { /* ignore */ }
      }
      await new Promise((r) => setTimeout(r, 120));

      fs.writeFileSync(doneFile, "EXIT");
      const exit = await session.wait();
      expect(exit.groupEmptyConfirmed).toBe(false);
    }
  }, 20_000);
});
