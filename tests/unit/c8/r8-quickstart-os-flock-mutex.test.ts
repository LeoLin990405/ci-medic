// R8-02 (A1 #6 + A2 #3) Canon TDD reproduction tests:
// Replace separated `read -> dead PID check -> renameSync` stale-lock takeover in `quickstart.ts` with a
// process-lifetime OS exclusive lock (`fcntl(F_SETLK, F_WRLCK)` via built-in `node:sqlite` `BEGIN EXCLUSIVE`
// + in-process inode guard) on a verified regular lock file inside `data/`:
// 1. OS kernel releases the lock automatically on `SIGKILL` / crash even if the dead holder's PID is
//    immediately recycled (`isPidAlive: () => true`), with ZERO stale-lock takeover window.
// 2. Two concurrent stale-lock recoverers interleaved with a third `start`/`--stop` operation can NEVER
//    displace a live lock holder; mutual exclusion guarantees at most 1 active holder at every instant.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function waitForFileContains(filePath: string, needle: string, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const tick = (): void => {
      if (existsSync(filePath) && readFileSync(filePath, "utf8").includes(needle)) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe("R8-02 (A1 #6 + A2 #3): process-lifetime OS exclusive lock replacing stale-lock renameSync race", () => {
  it("releases OS exclusive lock automatically on SIGKILL even when dead holder PID is immediately recycled (no stale PID-file check)", async () => {
    const repoDir = tmp("r8-02-sigkill-release");
    const dataDir = join(repoDir, "data");
    mkdirSync(dataDir, { recursive: true });
    const markerFile = join(dataDir, "holder-ready.txt");

    // Spawn a real child process running `runQuickstart --stop` that pauses INSIDE the mutex critical section!
    const holderScript = `
      import { writeFileSync } from "node:fs";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runQuickstart } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      await runQuickstart({
        repoDir: ${JSON.stringify(repoDir)},
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 15000,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: () => {
          writeFileSync(${JSON.stringify(markerFile)}, "HELD:" + String(process.pid));
          const until = Date.now() + 15000;
          while (Date.now() < until) {}
          return false;
        },
      });
    `;
    // Put a dummy pidfile so `--stop` enters the loop and calls `isPidAlive` inside the lock!
    writeFileSync(join(dataDir, "quickstart.pid"), "77771\n");
    const holderPath = join(tmp("r8-02-holder"), "holder.mjs");
    writeFileSync(holderPath, holderScript);

    let holderExited = false;
    const holder = spawn(process.execPath, [holderPath], { cwd: repoDir, stdio: "ignore" });
    holder.once("exit", () => {
      holderExited = true;
    });

    try {
      const held = await waitForFileContains(markerFile, "HELD:", 8000);
      expect(held).toBe(true);

      // While holder is alive, a concurrent `--stop` MUST be refused.
      const whileHeld = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === holder.pid,
      });
      expect(whileHeld.exitCode).toBe(1);
      expect(whileHeld.stderr).toMatch(/already in progress/i);

      // Now SIGKILL the holder so it NEVER runs release()!
      holder.kill("SIGKILL");
      await new Promise<void>((r) => {
        if (holderExited) r();
        else holder.once("exit", () => r());
      });

      // Immediately run `--stop` with `isPidAlive: (p) => p !== 77771` (simulating immediate OS PID reuse
      // of holder's PID!). Because the OS kernel released the exclusive lock on SIGKILL, this MUST acquire
      // immediately and NOT fail with "already in progress"!
      const afterCrash = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p !== 77771,
      });
      expect(afterCrash.stderr).not.toMatch(/already in progress/i);
      expect(afterCrash.exitCode, afterCrash.stderr).toBe(0);
    } finally {
      if (!holderExited) {
        try {
          holder.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
  }, 15_000);

  it("interleaves two stale-lock recoverers with a third start/--stop operation proving strict mutual exclusion (max 1 active holder, zero live-lock displacement)", async () => {
    const repoDir = tmp("r8-02-concurrency");
    const dataDir = join(repoDir, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "quickstart.pid"), "77772\n");
    const traceLog = join(dataDir, "mutex-trace.log");
    writeFileSync(traceLog, "");

    // Spawn 6 concurrent real Node child processes (2 stale-lock recoverers + 2 `--stop` + 2 `--detach` start)
    // racing simultaneously across 3 waves, logging ENTER/EXIT around a 45ms critical section.
    // Under the old `read -> dead PID check -> renameSync` protocol, recoverers with `isPidAlive: () => false`
    // displace a live holder's lock and allow concurrent critical-section overlap (maxConcurrent > 1)!
    const workerScript = `
      import { appendFileSync } from "node:fs";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runQuickstart } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      const workerId = process.argv[2];
      const mode = process.argv[3]; // "recover" | "stop" | "start"
      const traceLog = ${JSON.stringify(traceLog)};
      for (let round = 0; round < 3; round += 1) {
        const res = await runQuickstart({
          repoDir: ${JSON.stringify(repoDir)},
          args: mode === "start" ? ["--detach"] : ["--stop"],
          env: {},
          stopTimeoutMs: 120,
          readyTimeoutMs: 120,
          validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:59995" }),
          // In "recover" mode, simulate stale-PID view (returning false for lock PIDs) to try to trigger renameSync displacement!
          isPidAlive: (p) => {
            if (p === 77772) return true;
            return mode === "recover" ? false : p === process.pid;
          },
          verifyPidIdentity: () => {
            appendFileSync(traceLog, "ENTER:" + workerId + ":" + String(round) + "\\n");
            const until = Date.now() + 45;
            while (Date.now() < until) {}
            appendFileSync(traceLog, "EXIT:" + workerId + ":" + String(round) + "\\n");
            return false;
          },
          spawnHost: () => {
            appendFileSync(traceLog, "ENTER:" + workerId + ":" + String(round) + "\\n");
            const until = Date.now() + 45;
            while (Date.now() < until) {}
            appendFileSync(traceLog, "EXIT:" + workerId + ":" + String(round) + "\\n");
            return { pid: 77773, kill: () => {}, waitExit: async () => true };
          },
          readProcessIdentity: () => null,
          pollReady: async () => false,
        });
        if (res.exitCode === 0 || res.exitCode === 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }
    `;
    const workerPath = join(tmp("r8-02-worker"), "worker.mjs");
    writeFileSync(workerPath, workerScript);

    const roles: Array<[string, string]> = [
      ["rec1", "recover"],
      ["rec2", "recover"],
      ["stop1", "stop"],
      ["stop2", "stop"],
      ["start1", "start"],
      ["start2", "start"],
    ];

    // Seed a pre-existing dead-PID quickstart.op.lock to trigger simultaneous stale-lock recovery right at wave 0!
    writeFileSync(join(dataDir, "quickstart.op.lock"), "999998:dead-token\n");

    const procs = roles.map(([id, mode]) =>
      spawn(process.execPath, [workerPath, id, mode], {
        cwd: repoDir,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );

    const exitCodes = await Promise.all(
      procs.map(
        (child) =>
          new Promise<number>((resolve) => {
            child.once("exit", (code) => resolve(code ?? 1));
          }),
      ),
    );
    expect(exitCodes.every((c) => c === 0)).toBe(true);

    // Analyze trace log: active count MUST NEVER exceed 1 at any instant!
    const lines = readFileSync(traceLog, "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    let active = 0;
    let maxConcurrent = 0;
    let totalEntries = 0;
    for (const line of lines) {
      if (line.startsWith("ENTER:")) {
        active += 1;
        totalEntries += 1;
        if (active > maxConcurrent) maxConcurrent = active;
      } else if (line.startsWith("EXIT:")) {
        active -= 1;
      }
    }
    expect(totalEntries).toBeGreaterThan(0);
    expect(active).toBe(0);
    expect(maxConcurrent).toBe(1);
    appendFileSync(traceLog, `# verified total=${String(totalEntries)} max=${String(maxConcurrent)}\n`);
  }, 20_000);
});
