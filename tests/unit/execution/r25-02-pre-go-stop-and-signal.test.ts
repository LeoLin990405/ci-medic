// R25-02 (A1 #5 + A2 #2): session.stop(0) before `go`, even when Group B identity is not ready yet,
// must close the go pipe and reclaim both groups. It must not resume into notified / go.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToClean: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAliveKernel(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 400))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function writePreGoShim(root: string, pidFile: string, execFile: string): string {
  const shimPath = path.join(root, "pre-go-shim.mjs");
  fs.writeFileSync(
    shimPath,
    [
      'import fs from "node:fs";',
      "const STATUS_FD = 4;",
      "const w = (ch) => { try { fs.writeSync(STATUS_FD, ch); } catch { /* ignore */ } };",
      'w("R");',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'let buf = "";',
      'const gate = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: false });',
      "let sawGo = false;",
      'gate.on("data", (c) => {',
      "  buf += c;",
      '  if (buf.indexOf("\\n") === -1) return;',
      "  sawGo = true;",
      `  fs.writeFileSync(${JSON.stringify(execFile)}, "exec\\n");`,
      "  setInterval(() => {}, 1000);",
      "});",
      'gate.on("end", () => { if (!sawGo) setInterval(() => {}, 1000); });',
      'gate.on("error", () => { if (!sawGo) setInterval(() => {}, 1000); });',
    ].join("\n"),
    "utf8",
  );
  return shimPath;
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return pred();
}

describe("R25-02: stop before go locks the release pipe even without Group B identity", () => {
  it("session.stop(0) before Group B identity is ready writes zero go and reclaims both groups", async () => {
    const root = makeTempDir("cimedic-r25-02-stop-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t_r25_02", ".cimedic", "o_r25_02");
    const treeDir = path.join(dataDir, "workspaces", "t_r25_02", "tree");
    const tempDir = path.join(dataDir, "workspaces", "t_r25_02", "tmp");
    const pauseDir = path.join(root, "pause");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(pauseDir, { recursive: true });
    const pidFile = path.join(root, "shim.pid");
    const execFile = path.join(root, "exec.sentinel");
    const shimPath = writePreGoShim(root, pidFile, execFile);
    // Ownership probes refuse every candidate so a pre-identity stop cannot land a verified signal.
    // Release must still refuse `go` instead of continuing once the pause ends.
    const denyVerifyPy = path.join(root, "deny-verify-py.sh");
    fs.writeFileSync(
      denyVerifyPy,
      `#!/bin/sh
if [ "$1" = "-c" ] && printf '%s' "$2" | grep -q expected_is_microsec; then
  printf '%s\\n' '{"state":"unconfirmed","verifiedPids":[]}'
  exit 0
fi
exec /usr/bin/python3 "$@"
`,
      { mode: 0o755 },
    );
    const goalId = "g_r25_02_prego";
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId: "t_r25_02",
      outboxId: `o_r25_02_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      releaseTimeoutMs: 15_000,
      pythonBinary: denyVerifyPy,
      l0Config: { maxConsecutivePsErrors: 1000 },
      testPauseDir: pauseDir,
      testPausePoints: ["launcher.before_group_b_identity"],
      testExecShimScriptPath: shimPath,
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessionsToClean.push(session);
    const releasePromise = session.release().catch(() => null);
    const paused = await waitUntil(
      () => fs.existsSync(path.join(pauseDir, "launcher.before_group_b_identity.reached")),
      8_000,
    );
    expect(paused).toBe(true);
    const gotPid = await waitUntil(() => fs.existsSync(pidFile), 2_000);
    expect(gotPid).toBe(true);
    const groupBPgid = Number(fs.readFileSync(pidFile, "utf8").trim());
    pgidsToClean.push(groupBPgid, session.launcherPid);
    expect(isGroupAliveKernel(groupBPgid)).toBe(true);
    expect(isPidAlive(session.launcherPid)).toBe(true);

    await session.stop(0);
    await new Promise((r) => setTimeout(r, 40));
    fs.writeFileSync(path.join(pauseDir, "launcher.before_group_b_identity.release"), "go\n");
    await releasePromise;
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 4_000))]);

    const lifePath = path.join(dataDir, "lifecycle", `${goalId}.jsonl`);
    const life = fs.existsSync(lifePath) ? fs.readFileSync(lifePath, "utf8") : "";
    expect(life.includes('"kind":"notified"'), life).toBe(false);
    expect(fs.existsSync(execFile)).toBe(false);
    const groupBGone = await waitUntil(() => !isGroupAliveKernel(groupBPgid), 2_500);
    const groupAGone = await waitUntil(() => !isPidAlive(session.launcherPid), 2_500);
    expect(groupBGone).toBe(true);
    expect(groupAGone).toBe(true);
  }, 20_000);

  it("pre-go stop before leader_start does not kill(-pgidB) and still reaps the direct child", async () => {
    const root = makeTempDir("cimedic-r26-02-grand-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t_r26_02", ".cimedic", "o_r26_02");
    const treeDir = path.join(dataDir, "workspaces", "t_r26_02", "tree");
    const tempDir = path.join(dataDir, "workspaces", "t_r26_02", "tmp");
    const pauseDir = path.join(root, "pause");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(pauseDir, { recursive: true });
    const pidFile = path.join(root, "shim.pid");
    const grandFile = path.join(root, "grand.pid");
    const execFile = path.join(root, "exec.sentinel");
    const shimPath = path.join(root, "pre-go-grand.mjs");
    fs.writeFileSync(
      shimPath,
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        "const STATUS_FD = 4;",
        "const w = (ch) => { try { fs.writeSync(STATUS_FD, ch); } catch { /* ignore */ } };",
        'w("R");',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "const grand = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000);'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(grandFile)}, String(grand.pid));`,
        'let buf = "";',
        'const gate = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: false });',
        "let sawGo = false;",
        'gate.on("data", (c) => {',
        "  buf += c;",
        '  if (buf.indexOf("\\n") === -1) return;',
        "  sawGo = true;",
        `  fs.writeFileSync(${JSON.stringify(execFile)}, "exec\\n");`,
        "  setInterval(() => {}, 1000);",
        "});",
        'gate.on("end", () => { if (!sawGo) setInterval(() => {}, 1000); });',
        'gate.on("error", () => { if (!sawGo) setInterval(() => {}, 1000); });',
      ].join("\n"),
      "utf8",
    );
    const goalId = "g_r26_02_prego";
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId: "t_r26_02",
      outboxId: `o_r26_02_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      releaseTimeoutMs: 15_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      testPauseDir: pauseDir,
      testPausePoints: ["launcher.before_group_b_identity"],
      testExecShimScriptPath: shimPath,
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessionsToClean.push(session);
    const releasePromise = session.release().catch(() => null);
    const paused = await waitUntil(
      () => fs.existsSync(path.join(pauseDir, "launcher.before_group_b_identity.reached")),
      8_000,
    );
    expect(paused).toBe(true);
    const gotGrand = await waitUntil(() => fs.existsSync(grandFile), 2_000);
    expect(gotGrand).toBe(true);
    const shimPid = Number(fs.readFileSync(pidFile, "utf8").trim());
    const grandPid = Number(fs.readFileSync(grandFile, "utf8").trim());
    pgidsToClean.push(shimPid, grandPid, session.launcherPid);
    expect(isPidAlive(shimPid)).toBe(true);
    expect(isPidAlive(grandPid)).toBe(true);

    await session.stop(0);
    await new Promise((r) => setTimeout(r, 80));
    fs.writeFileSync(path.join(pauseDir, "launcher.before_group_b_identity.release"), "go\n");
    await releasePromise;
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 4_000))]);

    const lifePath = path.join(dataDir, "lifecycle", `${goalId}.jsonl`);
    const life = fs.existsSync(lifePath) ? fs.readFileSync(lifePath, "utf8") : "";
    expect(life.includes('"kind":"notified"'), life).toBe(false);
    expect(life.includes('"kind":"go"'), life).toBe(false);
    expect(fs.existsSync(execFile)).toBe(false);
    const shimGone = await waitUntil(() => !isPidAlive(shimPid), 2_500);
    expect(shimGone, "direct child was not reaped").toBe(true);
    expect(isPidAlive(grandPid), "kill(-pgidB) reaped the grandchild").toBe(true);
  }, 20_000);
});
