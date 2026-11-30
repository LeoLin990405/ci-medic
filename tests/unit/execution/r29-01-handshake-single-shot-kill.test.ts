// R29-01: handshake failure may signal the live direct child at most once.
// A launcher that has already exited must receive zero SIGKILL (PID reuse).
// Repeated cleanup calls while the child is still alive are idempotent.
import { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const strayPids: number[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of strayPids.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

interface KillNote {
  readonly pid: number;
  readonly alive: boolean;
}

function installKillCounter(swallowPids: Set<number>, swallowResult = true, swallowAll = false): {
  readonly notes: KillNote[];
  restore(): void;
} {
  const notes: KillNote[] = [];
  const originalKill = process.kill.bind(process);
  const originalProto = ChildProcess.prototype.kill;
  let noting = false;

  function alive(pid: number): boolean {
    try {
      originalKill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  function note(pid: number): void {
    if (noting || !Number.isInteger(pid) || pid <= 0) return;
    noting = true;
    try {
      notes.push({ pid, alive: alive(pid) });
    } finally {
      noting = false;
    }
  }

  const wrappedProcess = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === "SIGKILL" && typeof pid === "number" && pid > 0) {
      note(pid);
      if (swallowAll || swallowPids.has(pid)) return swallowResult;
    }
    return originalKill(pid, signal);
  }) as typeof process.kill;
  process.kill = wrappedProcess;

  ChildProcess.prototype.kill = function kill(this: ChildProcess, signal?: NodeJS.Signals | number): boolean {
    const pid = this.pid ?? 0;
    if (signal === "SIGKILL" && pid > 0) {
      note(pid);
      if (swallowAll || swallowPids.has(pid)) return swallowResult;
    }
    return originalProto.call(this, signal);
  };

  return {
    notes,
    restore() {
      process.kill = originalKill;
      ChildProcess.prototype.kill = originalProto;
    },
  };
}

function launcherDirs(prefix: string): { root: string; dataDir: string; metaDir: string; treeDir: string; tempDir: string } {
  const root = makeTemp(prefix);
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "meta");
  const treeDir = path.join(root, "tree");
  const tempDir = path.join(root, "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { root, dataDir, metaDir, treeDir, tempDir };
}

describe("R29-01 single-shot handshake cleanup", () => {
  it("sends zero SIGKILL after the launcher exits before ready", async () => {
    const dirs = launcherDirs("cimedic-r29-01-exit-");
    const pidFile = path.join(dirs.root, "launcher.pid");
    const script = path.join(dirs.root, "exit-launcher.mjs");
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "process.exit(0);",
        "",
      ].join("\n"),
      "utf8",
    );
    const counter = installKillCounter(new Set());
    try {
      await expect(
        startLauncher({
          dataDir: dirs.dataDir,
          metaDir: dirs.metaDir,
          treeDir: dirs.treeDir,
          tempDir: dirs.tempDir,
          goalId: "g_r29_01_exit",
          taskId: "t_r29_01_exit",
          outboxId: "o_r29_01_exit",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          launcherScriptPath: script,
          handshakeTimeoutMs: 2000,
          useSeatbelt: false,
        }),
      ).rejects.toThrow(/before ready|handshake|control pipe/i);
      const launcherPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(launcherPid) && launcherPid > 1).toBe(true);
      const afterExit = counter.notes.filter((n) => n.pid === launcherPid && !n.alive);
      expect(afterExit, "SIGKILL after the child already exited").toEqual([]);
    } finally {
      counter.restore();
    }
  }, 10_000);

  it("signals SIGKILL at most once before exit and never after close when the handshake times out", async () => {
    const dirs = launcherDirs("cimedic-r29-01-timeout-");
    const pidFile = path.join(dirs.root, "launcher.pid");
    const script = path.join(dirs.root, "hang-launcher.mjs");
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "setInterval(() => {}, 1e9);",
        "",
      ].join("\n"),
      "utf8",
    );
    const counter = installKillCounter(new Set());
    try {
      await expect(
        startLauncher({
          dataDir: dirs.dataDir,
          metaDir: dirs.metaDir,
          treeDir: dirs.treeDir,
          tempDir: dirs.tempDir,
          goalId: "g_r29_01_to",
          taskId: "t_r29_01_to",
          outboxId: "o_r29_01_to",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          launcherScriptPath: script,
          handshakeTimeoutMs: 1500,
          useSeatbelt: false,
        }),
      ).rejects.toThrow(/handshake timeout/i);
      const launcherPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      strayPids.push(launcherPid);
      const mine = counter.notes.filter((n) => n.pid === launcherPid);
      const whileAlive = mine.filter((n) => n.alive);
      const afterExit = mine.filter((n) => !n.alive);
      expect(whileAlive.length, "SIGKILL while the child is alive").toBeLessThanOrEqual(1);
      expect(afterExit, "SIGKILL after exit/close").toEqual([]);
    } finally {
      counter.restore();
    }
  }, 15_000);

  it("closes the control pipes and reclaims the launcher when SIGKILL delivery fails (real cleanup outcome)", async () => {
    const dirs = launcherDirs("cimedic-r29-01-killfail-");
    const pidFile = path.join(dirs.root, "launcher.pid");
    const eofFile = path.join(dirs.root, "stdin-eof");
    const script = path.join(dirs.root, "disconnect-launcher.mjs");
    // Minimal stand-in for launcher.js's parent-disconnect contract: it never sends `ready`
    // (so the handshake times out) and exits ONLY when the host closes the control pipe.
    fs.writeFileSync(
      script,
      [
        'import fs from "node:fs";',
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "process.stdin.resume();",
        "const bye = () => {",
        `  try { fs.writeFileSync(${JSON.stringify(eofFile)}, "eof"); } catch {}`,
        "  process.exit(0);",
        "};",
        'process.stdin.on("end", bye);',
        'process.stdin.on("close", bye);',
        "setInterval(() => {}, 1e9);",
        "",
      ].join("\n"),
      "utf8",
    );
    const swallowed = new Set<number>();
    const counter = installKillCounter(swallowed, false, true);
    const originalKill = process.kill.bind(process);
    const arm = setInterval(() => {
      try {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(pid) && pid > 1) swallowed.add(pid);
      } catch { /* pid file not written yet */ }
    }, 5);
    try {
      let caught: unknown = null;
      try {
        await startLauncher({
          dataDir: dirs.dataDir,
          metaDir: dirs.metaDir,
          treeDir: dirs.treeDir,
          tempDir: dirs.tempDir,
          goalId: "g_r29_01_killfail",
          taskId: "t_r29_01_killfail",
          outboxId: "o_r29_01_killfail",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          launcherScriptPath: script,
          handshakeTimeoutMs: 1500,
          useSeatbelt: false,
        });
      } catch (err) {
        caught = err;
      }
      expect(caught, "handshake must fail").toBeTruthy();
      expect(String((caught as Error).message)).toMatch(/handshake timeout/i);
      // Production must report the unconfirmed kill rather than silently orphaning the launcher.
      expect((caught as { launcherKillUnconfirmed?: boolean }).launcherKillUnconfirmed).toBe(true);
      const launcherPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      // Do NOT push to strayPids: the production pipe-close cleanup must reclaim the child on its own.
      let exited = false;
      for (let i = 0; i < 100; i += 1) {
        try { originalKill(launcherPid, 0); } catch { exited = true; break; }
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(eofFile), "production must close the control pipe so the launcher disconnects").toBe(true);
      expect(exited, "launcher must be reclaimed by production cleanup, not test teardown").toBe(true);
      const afterExit = counter.notes.filter((n) => n.pid === launcherPid && !n.alive);
      expect(afterExit, "no SIGKILL may be dispatched after the child exited").toEqual([]);
    } finally {
      clearInterval(arm);
      counter.restore();
    }
  }, 15_000);
});
