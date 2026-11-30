// R15-03 + R16-01 (Auditor 1 C1, Imp #1; Auditor 2 C5, Imp #2 / C6-TR-08a[b,c,d,g], C6-TR-09/09a/10, C6-STOP-01, C6-INT-03, R44b①, R45b③④):
// 1. Launcher teardown MUST keep descendant tracking active through Group B + descendant reap, catch
//    deterministic post-exit late forks verified via barrier (zero vacuous pass), and NEVER seal `drained`
//    when live descendants remain or reap budget expires.
// 2. Standalone stop_worker with default 2s kill grace MUST follow strict frozen R45b ③④ order:
//    Step 1 kill Group A (custody watcher survives in its own independent PGID) -> Step 2 re-read worker.pid ->
//    Step 3 SIGTERM Group B + FULL nominal 2000ms grace from SIGTERM dispatch -> Step 4 SIGKILL Group B +
//    escaped descendants + custody drain confirmation, sealing `drained` cleanly without deadlocking.
// 3. MockWorkerRunner.dispose() MUST wire readTrackedDescendants + rereadPidRecord on abnormal launcher exit,
//    reap escaped clean-env descendants, and fail closed (retaining .cimedic/) when custody watcher died
//    leaving an undrained ledger or when records vanish after release.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createConfiguredFakeWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAliveKernel(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function findCustodyWatcherProc(launcherPid: number, pgidB: number): { readonly pid: number; readonly pgid: number } | null {
  if (process.platform === "darwin") {
    const py = `
import ctypes, json, struct, sys
parent = int(sys.argv[1])
pgid_b = int(sys.argv[2])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
lib.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
lib.proc_listchildpids.restype = ctypes.c_int
arr = (ctypes.c_int32 * 64)()
got = lib.proc_listchildpids(parent, arr, 64 * 4)
bsd = ctypes.create_string_buffer(136)
abuf = ctypes.create_string_buffer(65536)
for i in range(max(0, min(got, 64))):
    pid = int(arr[i])
    if pid <= 1 or pid == pgid_b:
        continue
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) >= 136:
        mib = (ctypes.c_int * 3)(1, 49, pid)
        sz = ctypes.c_size_t(65536)
        if lib.sysctl(mib, 3, abuf, ctypes.byref(sz), None, 0) != 0 or sz.value <= 4:
            continue
        if b"descendants.jsonl" not in abuf.raw[:sz.value]:
            continue
        pgid = struct.unpack_from("<I", bsd.raw, 100)[0]
        print(json.dumps({"pid": pid, "pgid": pgid}))
        sys.exit(0)
print("null")
`;
    const res = spawnSync("/usr/bin/python3", ["-c", py, String(launcherPid), String(pgidB)], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout.trim()) as { pid?: number; pgid?: number } | null;
        if (parsed && typeof parsed.pid === "number" && typeof parsed.pgid === "number") {
          return { pid: parsed.pid, pgid: parsed.pgid };
        }
      } catch {
        return null;
      }
    }
    return null;
  }
  if (process.platform === "linux") {
    try {
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid <= 1 || pid === pgidB || pid === process.pid) continue;
        try {
          const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const rp = raw.lastIndexOf(")");
          if (rp === -1) continue;
          const fields = raw.slice(rp + 1).trim().split(/\s+/);
          const ppid = Number(fields[1]);
          const pgid = Number(fields[2]);
          if (ppid === launcherPid && Number.isInteger(pgid) && pgid > 1) {
            const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
            if (cmdline.includes("linux-custody-watcher")) {
              return { pid, pgid };
            }
          }
        } catch {
          // exited
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function waitForFile(filePath: string, timeoutMs = 4000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const content = fs.readFileSync(filePath, "utf8").trim();
      if (content.length > 0) return content;
    }
    await new Promise<void>((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

afterEach(async () => {
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R15-03 / R16-01: Continuous teardown reap tracking, frozen R45b standalone stop_worker, & ledger-backed mock dispose", () => {
  it("keeps descendant tracking active through reap (catching barrier-proven post-exit late fork with zero vacuous pass) AND refuses to seal drained when reap budget expires with live descendants (A1 C2, A1 Imp #1, A2 #3, A2 Imp #2)", async () => {
    const root = makeTempDir("cimedic-r15-03-reap-");
    const dataDir = path.join(root, "data");
    const runtime = createFsExecutionRuntime(dataDir);

    // Subcase A: Deterministic post-exit late fork using inherited pipe EOF barrier.
    // 1. root spawns detached clean-env `mid` holding an open stdin pipe from root.
    // 2. root waits for `midReadyFile` (proving `mid` is booted & listening on stdin EOF), then root exits 0.
    // 3. The instant root exits (triggering launcher teardown), OS closes `mid`'s stdin pipe (<1ms).
    // 4. `mid` immediately forks detached clean-env `late` and atomically writes `late.pid` to `lateChildPidFile`.
    // 5. Test UNCONDITIONALLY asserts `lateChildPidFile` exists, `groupEmptyConfirmed === true`, and BOTH `mid` & `late` are ESRCH!
    {
      const taskId = "t_r15_03_latefork";
      const outboxId = "o_r15_03_latefork";
      const metaDir = runtime.metaDirForTask(taskId, outboxId);
      const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
      const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const midReadyFile = path.join(treeDir, "mid-ready.pid");
      const lateChildPidFile = path.join(treeDir, "late-child.pid");

      const midScript = [
        "const fs = require('node:fs');",
        "const cp = require('node:child_process');",
        `const midTmp = ${JSON.stringify(`${midReadyFile}.tmp`)};`,
        `const midFinal = ${JSON.stringify(midReadyFile)};`,
        `const lateTmp = ${JSON.stringify(`${lateChildPidFile}.tmp`)};`,
        `const lateFinal = ${JSON.stringify(lateChildPidFile)};`,
        "let forked = false;",
        "function forkLate() {",
        "  if (forked) return;",
        "  forked = true;",
        "  const late = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore', env: {} });",
        "  late.unref();",
        "  if (late.pid) { fs.writeFileSync(lateTmp, String(late.pid), 'utf8'); fs.renameSync(lateTmp, lateFinal); }",
        "}",
        "process.stdin.on('end', forkLate);",
        "process.stdin.on('close', forkLate);",
        "process.stdin.resume();",
        "fs.writeFileSync(midTmp, String(process.pid), 'utf8');",
        "fs.renameSync(midTmp, midFinal);",
        "setInterval(() => {}, 1000);",
      ].join(" ");

      const rootScript = [
        "const fs = require('node:fs');",
        "const cp = require('node:child_process');",
        `const midReady = ${JSON.stringify(midReadyFile)};`,
        `const mid = cp.spawn(process.execPath, ['-e', ${JSON.stringify(midScript)}], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {} });`,
        "mid.unref();",
        // Keep one short Group B child so mid's pipe EOF triggers right as root exits & Group B begins teardown
        "const dl = Date.now() + 3500;",
        "while (!fs.existsSync(midReady) && Date.now() < dl) {}",
        "process.exit(0);",
      ].join(" ");

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r15_03_late",
        taskId,
        outboxId,
        role: "worker",
        command: process.execPath,
        args: ["-e", rootScript],
        env: {},
      });
      sessionsToClean.push(session);
      await session.release();
      const midPid = Number(await waitForFile(midReadyFile, 4000));
      pidsToKill.push(midPid);
      const exitInfo = await session.wait();
      await session.waitLauncherExit();

      // ZERO VACUOUS PASS: late-fork grandchild MUST have actually forked before drain completed!
      expect(fs.existsSync(lateChildPidFile)).toBe(true);
      const latePid = Number(fs.readFileSync(lateChildPidFile, "utf8").trim());
      expect(Number.isInteger(latePid) && latePid > 1).toBe(true);
      pidsToKill.push(latePid);

      expect(exitInfo.groupEmptyConfirmed).toBe(true);
      expect(isPidAliveKernel(midPid)).toBe(false);
      expect(isPidAliveKernel(latePid)).toBe(false);
    }

    // Subcase B: Reap budget already expired while detached clean-env descendant is STILL ALIVE ->
    // launcher MUST NOT seal `drained` and MUST report groupEmptyConfirmed=false!
    {
      const taskId = "t_r15_03_expired";
      const outboxId = "o_r15_03_expired";
      const metaDir = runtime.metaDirForTask(taskId, outboxId);
      const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
      const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const survPidFile = path.join(treeDir, "surv.pid");
      const rootScript = [
        "const cp = require('node:child_process');",
        `const surv = cp.spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(" + ${JSON.stringify(JSON.stringify(survPidFile))} + ", String(process.pid)); setInterval(() => {}, 1000);"], { detached: true, stdio: 'ignore', env: {} });`,
        "surv.unref();",
        "setInterval(() => {}, 1000);",
      ].join(" ");

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r15_03_exp",
        taskId,
        outboxId,
        role: "worker",
        command: process.execPath,
        args: ["-e", rootScript],
        env: {},
      });
      sessionsToClean.push(session);
      await session.release();
      const survPid = Number(await waitForFile(survPidFile, 4000));
      pidsToKill.push(survPid);
      await new Promise<void>((r) => setTimeout(r, 120));

      // Send stop with an ALREADY-EXPIRED monotonic deadline (1ms) so pre-seal reap budget is 0!
      await session.stop(0, 1);
      const exitInfo = await session.wait();
      await session.waitLauncherExit();

      expect(exitInfo.groupEmptyConfirmed).toBe(false);
      const snap = runtime.readTrackedDescendants!(metaDir, {
        outboxId,
        requireLedger: true,
        requireDrained: true,
      });
      expect(snap.drained).not.toBe(true);
      try { process.kill(survPid, "SIGKILL"); } catch { /* ignore */ }
    }
  }, 20_000);

  it("standalone stop_worker with default 2s kill grace follows frozen R45b ③④ order (Group A -> re-read PID -> Group B with full 2s grace -> SIGKILL + escaped descendant reap -> watcher seals drained) cleanly within <3.5s (A1 C1, A2 C5)", async () => {
    const root = makeTempDir("cimedic-r15-03-stopworker-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r15_03_sw";
    const taskId = "t_r15_03_sw";
    const startOutboxId = `o_r15_03_start_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const survPidFile = path.join(treeDir, "escaped.pid");
    // Worker ignores SIGTERM (so standalone stop_worker exercises the real 2s grace -> SIGKILL branch)
    // AND spawns a detached clean-env ({ env: {} }) descendant!
    const workerCode = [
      "process.on('SIGTERM', () => {});",
      "const cp = require('node:child_process');",
      `const d = cp.spawn(process.execPath, ['-e', "require('node:fs').writeFileSync(" + ${JSON.stringify(JSON.stringify(survPidFile))} + ", String(process.pid)); setInterval(() => {}, 1000);"], { detached: true, stdio: 'ignore', env: {} });`,
      "d.unref();",
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId: startOutboxId,
      role: "worker",
      command: process.execPath,
      args: ["-e", workerCode],
      env: {},
    });
    sessionsToClean.push(session);
    const startedInfo = await session.release();
    pidsToKill.push(startedInfo.pgid);
    const escapedPid = Number(await waitForFile(survPidFile, 4000));
    pidsToKill.push(escapedPid);
    await new Promise<void>((r) => setTimeout(r, 120));

    // Verify custody watcher runs in its OWN independent PGID (detached from launcher_pid)!
    const watcherProc = findCustodyWatcherProc(session.launcherPid, startedInfo.pgid);
    expect(watcherProc).not.toBeNull();
    if (watcherProc) {
      expect(watcherProc.pgid).not.toBe(session.launcherPid);
      expect(watcherProc.pgid).toBe(watcherProc.pid);
      pidsToKill.push(watcherProc.pid);
    }

    // Invoke standalone stop_worker WITHOUT activeHandles (independent kill path, grace_ms: 2000!)
    const pc = createProcessControl();
    const stopExec = createStopWorkerExecutor({
      processControl: pc,
      runtime,
    });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "o_r15_03_stop",
      goal_id: goalId,
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 2000 },
      attempts: 1,
      claim_token: "tok_r15_03_sw",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY33",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r15-03",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: true, goal_terminal: false, stop_requested: true };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("stop_worker must never read goal snapshot"); },
      async getTaskContext() {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: false,
          start_command: {
            outbox_id: startOutboxId,
            state: "running",
            error_code: null,
            spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
            spawn_host: "host-a",
          },
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const t0 = Date.now();
    const res = await stopExec.execute(stopCmd, ctx);
    const elapsedMs = Date.now() - t0;

    expect(res.kind).toBe("complete");
    expect(elapsedMs).toBeLessThan(3500);
    if (res.kind === "complete") {
      expect(res.drafts).toEqual([]);
    }
    expect(isPidAliveKernel(escapedPid)).toBe(false);
    expect(isPidAliveKernel(session.launcherPid)).toBe(false);

    // Verify strict frozen R45b ③④ order & full nominal 2,000 ms SIGTERM grace from lifecycle audit!
    const lifeRows = readLifecycleFromDir(dataDir, goalId);
    const sigRows = lifeRows.filter((r) => r.kind === "signal" && r.outbox_id === startOutboxId);
    const groupAKillIdx = sigRows.findIndex((r) => r.pgid === session.launcherPid && r.signal === "SIGKILL");
    const groupBTermIdx = sigRows.findIndex((r) => r.pgid === startedInfo.pgid && r.signal === "SIGTERM");
    const groupBKillIdx = sigRows.findIndex((r) => r.pgid === startedInfo.pgid && r.signal === "SIGKILL");
    expect(groupAKillIdx).toBeGreaterThanOrEqual(0);
    expect(groupBTermIdx).toBeGreaterThan(groupAKillIdx);
    expect(groupBKillIdx).toBeGreaterThan(groupBTermIdx);
    const termRow = sigRows[groupBTermIdx]!;
    const killRow = sigRows[groupBKillIdx]!;
    // Full nominal 2000ms grace started from SIGTERM dispatch (never truncated by Group A stop / pre-scan!)
    expect(killRow.monotonic_ms - termRow.monotonic_ms).toBeGreaterThanOrEqual(1950);

    const snap = runtime.readTrackedDescendants!(metaDir, {
      outboxId: startOutboxId,
      requireLedger: true,
      requireDrained: true,
    });
    expect(snap.drained).toBe(true);
    expect(snap.corrupt).not.toBe(true);
  }, 20_000);

  it("MockWorkerRunner.dispose() enforces descendants.jsonl after abnormal launcher exit and fails closed when watcher died leaving undrained ledger or records vanish after release (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r15-03-mockdispose-");
    const dataDir = path.join(root, "data");
    const runtime = createFsExecutionRuntime(dataDir);

    // Subcase A: Launcher + custody watcher + Group B killed abnormally leaving an escaped clean-env descendant & undrained ledger
    {
      const taskId = "t_r15_03_md_a";
      const outboxId = "o_r15_03_md_a";
      const metaDir = runtime.metaDirForTask(taskId, outboxId);
      const workspaceDir = path.join(dataDir, "workspaces", taskId, "tree");
      const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const survPidFile = path.join(workspaceDir, "surv.pid");
      const fakeWorkerScript = path.join(root, "fake-worker-a.cjs");
      fs.writeFileSync(
        fakeWorkerScript,
        `const cp = require("node:child_process");
const d = cp.spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(" + ${JSON.stringify(JSON.stringify(survPidFile))} + ", String(process.pid)); setInterval(() => {}, 1000);"], { detached: true, stdio: "ignore", env: {} });
d.unref();
setInterval(() => {}, 1000);
`,
        "utf8",
      );

      const runner = createConfiguredFakeWorkerRunner({
        executable: process.execPath,
        args: [fakeWorkerScript],
        dataDir,
      });
      const started = await runner.start({
        goalId: "g_r15_03_md",
        taskId,
        outboxId,
        workspaceDir,
        metaDir,
        mode: "noop",
        instructions: "dispose test A",
      });
      await started.handle.release();
      const survPid = Number(await waitForFile(survPidFile, 4000));
      pidsToKill.push(survPid);
      await new Promise<void>((r) => setTimeout(r, 150));

      // Kill independent custody watcher too (so descendants.jsonl stays genuinely undrained!) + Group A + Group B
      const watcherProc = findCustodyWatcherProc(started.handle.launcherPid, started.handle.pgid);
      if (watcherProc) {
        try { process.kill(watcherProc.pid, "SIGKILL"); } catch { /* ignore */ }
      }
      try { process.kill(-started.handle.launcherPid, "SIGKILL"); } catch { /* ignore */ }
      try { process.kill(started.handle.launcherPid, "SIGKILL"); } catch { /* ignore */ }
      try { process.kill(-started.handle.pgid, "SIGKILL"); } catch { /* ignore */ }
      await new Promise<void>((r) => setTimeout(r, 200));

      // dispose() MUST NOT silently succeed! It MUST check descendants.jsonl (reaping survPid & failing closed on undrained!)
      await expect(started.dispose()).rejects.toThrow(/unconfirmed/i);
      expect(fs.existsSync(metaDir)).toBe(true);
      expect(isPidAliveKernel(survPid)).toBe(false);
    }

    // Subcase B: Launcher + Group B killed abnormally AND launcher.json + worker.pid deleted after release ->
    // missing-records branch MUST fail closed (NEVER silently resolve!)
    {
      const taskId = "t_r15_03_md_b";
      const outboxId = "o_r15_03_md_b";
      const metaDir = runtime.metaDirForTask(taskId, outboxId);
      const workspaceDir = path.join(dataDir, "workspaces", taskId, "tree");
      const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const fakeWorkerScript = path.join(root, "fake-worker-b.cjs");
      fs.writeFileSync(fakeWorkerScript, "setInterval(() => {}, 1000);\n", "utf8");

      const runner = createConfiguredFakeWorkerRunner({
        executable: process.execPath,
        args: [fakeWorkerScript],
        dataDir,
      });
      const started = await runner.start({
        goalId: "g_r15_03_md",
        taskId,
        outboxId,
        workspaceDir,
        metaDir,
        mode: "noop",
        instructions: "dispose test B",
      });
      await started.handle.release();

      const watcherProc = findCustodyWatcherProc(started.handle.launcherPid, started.handle.pgid);
      if (watcherProc) {
        try { process.kill(watcherProc.pid, "SIGKILL"); } catch { /* ignore */ }
      }
      try { process.kill(started.handle.launcherPid, "SIGKILL"); } catch { /* ignore */ }
      try { process.kill(-started.handle.pgid, "SIGKILL"); } catch { /* ignore */ }
      await new Promise<void>((r) => setTimeout(r, 200));
      try { fs.unlinkSync(path.join(metaDir, "launcher.json")); } catch { /* ignore */ }
      try { fs.unlinkSync(path.join(metaDir, "worker.pid")); } catch { /* ignore */ }

      await expect(started.dispose()).rejects.toThrow(/unconfirmed/i);
      expect(fs.existsSync(metaDir)).toBe(true);
    }
  }, 20_000);
});
