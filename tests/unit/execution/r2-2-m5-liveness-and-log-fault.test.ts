// R2-2 (Auditor1 #2 / Auditor2 C2):
// - M5 kill timing harness MUST require independent liveness + SIGTERM-ignore readiness before starting clock,
//   measure until OS process group is truly empty (no constant-empty fake processControl),
//   and FAIL when shim/worker exits prematurely (e.g., exit 124) instead of recording 0 ms!
// - Log-fault (EISDIR) stop test MUST prove target was alive, received SIGTERM during EISDIR, and died to SIGKILL.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import { createActiveHandleRegistry } from "../../../src/execution/ports/runtime.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const HELPER_MOD = "tests/unit/execution/m5-timing-helper.ts";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R2-2: M5 kill timing liveness & real-empty enforcement and EISDIR live-signal proof (Auditor1 #2 / Auditor2 C2)", () => {
  it("M5 timing helper FAILS when worker/shim exits prematurely (e.g. exit 124) instead of falsely passing in 0 ms", async () => {
    const measureVerifiedKillTiming = await importOrFail<
      (opts: {
        dataDir: string;
        taskId: string;
        outboxId: string;
        runner: ReturnType<typeof createMockWorkerRunner>;
        stopExec: ReturnType<typeof createStopWorkerExecutor>;
        registry: ReturnType<typeof createActiveHandleRegistry>;
        mode?: string;
      }) => Promise<{ elapsedMs: number; signal: string | null }>
    >(HELPER_MOD, "measureVerifiedKillTiming");

    const dataDir = makeTmpDir("cimedic-r2-2-premature-");
    const brokenLauncher = path.join(dataDir, "exit124-launcher.mjs");
    fs.writeFileSync(
      brokenLauncher,
      `
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        for (const line of chunk.split("\\n")) {
          if (!line.trim()) continue;
          const m = JSON.parse(line);
          if (m.type === "init") {
            process.stdout.write(JSON.stringify({ type: "ready", launcher_pid: process.pid, launcher_start: "unavailable", pgid_A: process.pid }) + "\\n");
          } else if (m.type === "release") {
            process.stdout.write(JSON.stringify({ type: "started", pgid: 999999, leader_pid: 999999, leader_start: "unavailable" }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "exited", exitCode: 124, signal: null, groupEmptyConfirmed: true }) + "\\n");
            process.exit(0);
          }
        }
      });
      `,
      "utf8",
    );

    const runner = createMockWorkerRunner({ dataDir, launcherScriptPath: brokenLauncher });
    const registry = createActiveHandleRegistry();
    const createKernelProcessControl = await importOrFail<() => Parameters<typeof createStopWorkerExecutor>[0]["processControl"]>(
      HELPER_MOD,
      "createKernelGroupProcessControl",
    );
    const stopExec = createStopWorkerExecutor({
      activeHandles: registry,
      processControl: createKernelProcessControl(),
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return dataDir; },
      },
    });

    await expect(
      measureVerifiedKillTiming({
        dataDir,
        taskId: "t_premature",
        outboxId: "o_premature",
        runner,
        stopExec,
        registry,
      }),
    ).rejects.toThrow(/heartbeat|exited|alive|premature/i);
  });

  it("M5 timing helper succeeds on real hang_ignore_term ONLY after heartbeat + kernel liveness + 2s SIGKILL escalation + kernel ESRCH", async () => {
    const measureVerifiedKillTiming = await importOrFail<
      (opts: {
        dataDir: string;
        taskId: string;
        outboxId: string;
        runner: ReturnType<typeof createMockWorkerRunner>;
        stopExec: ReturnType<typeof createStopWorkerExecutor>;
        registry: ReturnType<typeof createActiveHandleRegistry>;
      }) => Promise<{ elapsedMs: number; signal: string | null }>
    >(HELPER_MOD, "measureVerifiedKillTiming");
    const createKernelProcessControl = await importOrFail<() => Parameters<typeof createStopWorkerExecutor>[0]["processControl"]>(
      HELPER_MOD,
      "createKernelGroupProcessControl",
    );

    const dataDir = makeTmpDir("cimedic-r2-2-real-");
    const runner = createMockWorkerRunner({ dataDir });
    const registry = createActiveHandleRegistry();
    const stopExec = createStopWorkerExecutor({
      activeHandles: registry,
      processControl: createKernelProcessControl(),
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return dataDir; },
      },
    });

    const sample = await measureVerifiedKillTiming({
      dataDir,
      taskId: "t_real_m5",
      outboxId: "o_real_m5",
      runner,
      stopExec,
      registry,
    });
    // Real hang_ignore_term MUST survive the 2000ms SIGTERM grace and die to SIGKILL!
    expect(sample.elapsedMs).toBeGreaterThanOrEqual(1500);
    expect(sample.elapsedMs).toBeLessThanOrEqual(3500);
    expect(sample.signal).toBe("SIGKILL");
  }, 10_000);

  it("stop-worker-executor.test.ts uses measureVerifiedKillTiming instead of constant-empty fake processControl", () => {
    const src = fs.readFileSync(path.resolve("tests/unit/execution/stop-worker-executor.test.ts"), "utf8");
    expect(src).toContain("measureVerifiedKillTiming");
    expect(src).toContain("createKernelGroupProcessControl");
  });

  it("EISDIR log-fault stop test proves live process received SIGTERM during fault and died to SIGKILL", async () => {
    const base = makeTmpDir("cimedic-r2-2-eisdir-");
    const dataDir = path.join(base, "data");
    const rootDir = path.join(dataDir, "workspaces", "t_eisdir");
    const treeDir = path.join(rootDir, "tree");
    const metaDir = path.join(rootDir, ".cimedic", "o_eisdir");
    const tempDir = path.join(rootDir, "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    let stdout = "";
    let resolveReady: (() => void) | null = null;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });

    const s = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r2_2_eisdir",
      taskId: "t_eisdir",
      outboxId: "o_eisdir",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        'process.on("SIGTERM", () => { process.stdout.write("GOT_SIGTERM\\n"); }); process.stdout.write("READY_IGNORE_TERM\\n"); setInterval(() => {}, 1000);',
      ],
      onOutput: (c) => {
        if (c.stream === "stdout") {
          stdout += Buffer.from(c.chunk).toString("utf8");
          if (stdout.includes("READY_IGNORE_TERM") && resolveReady) {
            resolveReady();
            resolveReady = null;
          }
        }
      },
    });
    const started = await s.release();
    await Promise.race([
      readyPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("target never became ready")), 3000)),
    ]);

    // Verify target process group is ACTUALLY ALIVE in OS right before sabotaging lifecycle path!
    expect(() => process.kill(-started.pgid, 0)).not.toThrow();

    const lifePath = path.join(dataDir, "lifecycle", "g_r2_2_eisdir.jsonl");
    fs.rmSync(lifePath, { force: true });
    fs.mkdirSync(lifePath, { recursive: true });

    const t0 = Date.now();
    await s.stop(900);
    const info = await s.wait();
    const elapsed = Date.now() - t0;

    expect(stdout).toContain("GOT_SIGTERM");
    expect(elapsed).toBeGreaterThanOrEqual(150);
    expect(elapsed).toBeLessThan(2500);
    expect(info.signal).toBe("SIGKILL");
    expect(info.groupEmptyConfirmed).toBe(true);
    expect(() => process.kill(-started.pgid, 0)).toThrow();
  });
});
