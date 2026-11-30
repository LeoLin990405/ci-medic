// R2-7 (Auditor1 #7 / Auditor2 Important #1):
// - Explicit key allowlist for both child env (launcher.js) and review env (sanitizeReviewEnv):
//   explicitly passed cfg.env CANNOT inject NODE_OPTIONS/DYLD_*/LD_PRELOAD/unknown keys or overwrite launcher identity fields
// - ulimit -t failure aborts launch immediately (NEVER continues to exec uncapped child!)
// - Consecutive ps sampling failures trigger bounded stop of Group B (never loses L0 supervision indefinitely)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { sanitizeReviewEnv } from "../../../src/review/application/run-review-executor.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { base: string; dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r2-7-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r2_7");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r2_7");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { base, dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R2-7: Explicit env allowlists, ulimit fail-fast abort, and consecutive ps-failure bounded stop (Auditor1 #7 / Auditor2 Imp #1)", () => {
  it("launcher.js uses an explicit key allowlist: cfg.env cannot inject NODE_OPTIONS/DYLD_*/unknown keys or overwrite identity fields", async () => {
    const ws = makeTmpWorkspace();
    let stdout = "";
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r2_7_env",
      taskId: "t_r2_7",
      outboxId: "o_r2_7_real_id",
      role: "worker",
      chaosProbe: true,
      command: process.execPath,
      args: ["-e", "process.stdout.write(JSON.stringify(process.env))"],
      env: {
        NODE_OPTIONS: "--require /tmp/should-never-load.js",
        DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
        LD_PRELOAD: "/tmp/evil.so",
        CIMEDIC_OUTBOX_ID: "spoofed-outbox-id",
        CIMEDIC_PROBE_LOCK_HELD: "0",
        HOME: "/tmp/spoofed-home",
        TMPDIR: "/tmp/spoofed-tmp",
        UNLISTED_HOST_VAR: "should-be-stripped",
        CI: "1",
      },
      onOutput: (c) => {
        if (c.stream === "stdout") stdout += Buffer.from(c.chunk).toString("utf8");
      },
    });
    await session.release();
    const exit = await session.wait();
    expect(exit.exitCode).toBe(0);

    const childEnv = JSON.parse(stdout) as Record<string, string | undefined>;
    // Launcher-owned identity & confinement fields MUST NOT be overwritten
    expect(childEnv["CIMEDIC_OUTBOX_ID"]).toBe("o_r2_7_real_id");
    expect(childEnv["CIMEDIC_PROBE_LOCK_HELD"]).toBe("1");
    expect(childEnv["HOME"]).toBe(ws.tempDir);
    expect(childEnv["TMPDIR"]).toBe(ws.tempDir);
    // Dangerous runtime options & unlisted keys MUST be stripped (R13-03 / A2 #3: NODE_OPTIONS is never set!)
    expect(childEnv["NODE_OPTIONS"]).toBeUndefined();
    expect(childEnv["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    expect(childEnv["LD_PRELOAD"]).toBeUndefined();
    expect(childEnv["UNLISTED_HOST_VAR"]).toBeUndefined();
    // Explicit safe allowlisted key passes through
    expect(childEnv["CI"]).toBe("1");
  });

  it("sanitizeReviewEnv uses an explicit key allowlist and strips NODE_OPTIONS, DYLD_*, LD_PRELOAD, credentials, and unknown vars", () => {
    const clean = sanitizeReviewEnv({
      PATH: "/usr/bin:/bin",
      NODE_OPTIONS: "--require /tmp/evil.js",
      DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
      LD_PRELOAD: "/tmp/evil.so",
      ARBITRARY_HOST_VAR: "secret-like-value",
      ANTHROPIC_API_KEY: "sk-ant-123",
      CIMEDIC_TEST_PAUSE_DIR: "/tmp/pause",
      CI: "1",
    });
    expect(clean["NODE_OPTIONS"]).toBeUndefined();
    expect(clean["DYLD_INSERT_LIBRARIES"]).toBeUndefined();
    expect(clean["LD_PRELOAD"]).toBeUndefined();
    expect(clean["ARBITRARY_HOST_VAR"]).toBeUndefined();
    expect(clean["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(clean["CIMEDIC_TEST_PAUSE_DIR"]).toBeUndefined();
    expect(clean["PATH"]).toBe("/usr/bin:/bin");
    expect(clean["CI"]).toBe("1");
  });

  it("ulimit -t failure aborts launch immediately and NEVER execs the target command", () => {
    const ws = makeTmpWorkspace();
    const sentinel = path.join(ws.treeDir, "should-not-run.txt");
    const launcherPath = path.resolve("src/execution/launcher.js");

    // Lower hard RLIMIT_CPU to 2s in a subshell, then ask launcher to set cpuSeconds=600 -> ulimit -t 600 MUST fail and abort launch!
    const driver = `
      const { spawn } = require("node:child_process");
      const proc = spawn(process.execPath, [${JSON.stringify(launcherPath)}, "--outbox", "o_ulim", "--marker", "cimedic-run-o_ulim"], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let buf = "";
      let sawStartFailed = false;
      let sawStarted = false;
      proc.stdout.on("data", (c) => {
        buf += c.toString("utf8");
        while (true) {
          const nl = buf.indexOf("\\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const f = JSON.parse(line);
          if (f.type === "ready") proc.stdin.write(JSON.stringify({ type: "release" }) + "\\n");
          else if (f.type === "started") sawStarted = true;
          else if (f.type === "start_failed") sawStartFailed = true;
          else if (f.type === "exited") {
            process.stdout.write(JSON.stringify({ sawStarted, sawStartFailed, exit: f }));
            process.exit(0);
          }
        }
      });
      proc.stdin.write(JSON.stringify({
        type: "init",
        dataDir: ${JSON.stringify(ws.dataDir)},
        metaDir: ${JSON.stringify(ws.metaDir)},
        treeDir: ${JSON.stringify(ws.treeDir)},
        tempDir: ${JSON.stringify(ws.tempDir)},
        goalId: "g_ulim",
        taskId: "t_ulim",
        outboxId: "o_ulim",
        role: "worker",
        command: process.execPath,
        args: ["-e", ${JSON.stringify(`require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN");`)}],
        redactedArgv: ["node", "-e", "..."],
        env: {},
        knownSecrets: [],
        workerTimeoutMs: 5000,
        l0Config: { cpuSeconds: 600 },
        chaosProbe: false,
        seatbeltPolicy: null,
      }) + "\\n");
    `;

    const res = spawnSync("/bin/sh", ["-c", 'ulimit -S -t 2 && ulimit -H -t 2 && exec "$@"', "--", process.execPath, "-e", driver], {
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout) as { sawStarted: boolean; sawStartFailed: boolean; exit: { execFailed?: boolean } };
    expect(parsed.sawStarted).toBe(false);
    expect(parsed.sawStartFailed).toBe(true);
    expect(parsed.exit.execFailed).toBe(true);
    expect(fs.existsSync(sentinel)).toBe(false);
  });

  it("consecutive ps sampling failures trigger a bounded stop of Group B instead of losing L0 supervision", async () => {
    const ws = makeTmpWorkspace();
    const failingPs = path.join(ws.base, "failing-ps.sh");
    fs.writeFileSync(failingPs, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const s = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r2_7_psfail",
      taskId: "t_r2_7",
      outboxId: "o_r2_7_psfail",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      workerTimeoutMs: 60_000,
      psBinary: failingPs,
      l0Config: { maxConsecutivePsErrors: 3 } as Parameters<typeof startLauncher>[0]["l0Config"],
    });

    const t0 = Date.now();
    await s.release();
    const info = await Promise.race([
      s.wait(),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 2500)),
    ]);

    if (info === "HUNG") {
      await s.stop(0);
      await s.wait();
    }
    expect(info).not.toBe("HUNG");
    expect(Date.now() - t0).toBeLessThan(2200);
    if (info !== "HUNG") {
      expect(info.signal).toBe("SIGKILL");
      expect(info.groupEmptyConfirmed).toBe(true);
      expect(info.l0SampleErrors).toBeGreaterThanOrEqual(3);
    }
  });
});
