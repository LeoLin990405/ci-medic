// R7-01 (A1 #1 + A2 #1 + A2 #2) Canon TDD reproduction tests:
// 1. Two-phase detached spawn handoff: if the launcher is SIGKILLed after spawning the detached child
//    and before persisting pid/meta/recovery metadata, the detached child exits immediately on release-pipe EOF
//    (never left running as an untracked orphan while `--stop` returns 0 `quickstart not running`).
// 2. Separate operation mutex (`data/quickstart.op.lock`) from durable surviving host record (`data/quickstart.lock`):
//    concurrent `--stop` or an interrupted `--stop` takeover NEVER removes/loses `data/quickstart.lock` before
//    the surviving host is confirmed exited.
// 3. OS-verified `cwd` & `instance_id` before EVERY signal in both `quickstart --stop` and `onboarding-check`:
//    two-checkout isolation ensures Checkout A NEVER signals Checkout B's host even if JSON metadata lies about `cwd`.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck } from "../../../src/control/adapters/cli/onboarding-check.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

const VALID_README = [
  "## Quickstart",
  "",
  "```bash onboarding",
  "npm ci",
  "npm run setup",
  "docker compose up -d postgres migrate",
  "npm run quickstart -- --detach",
  "npm run cli -- demo --scenario off-by-one",
  "```",
].join("\n");

describe("R7-01 (A1 #1 + A2 #1 + A2 #2): two-phase quickstart handoff, separate stop mutex, and OS-verified cwd/instance isolation", () => {
  it("two-phase detached spawn handoff: killing launcher BEFORE metadata persist causes detached child to exit immediately on gate EOF (never orphaned)", async () => {
    const repoDir = tmp("r7-01-two-phase-handoff");
    mkdirSync(join(repoDir, "src"), { recursive: true });
    mkdirSync(join(repoDir, "data"), { recursive: true });
    // Minimal mock src/main.ts that stays alive if started without gate!
    const startedMarker = join(repoDir, "data", "main-started.marker");
    writeFileSync(
      join(repoDir, "src/main.ts"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(startedMarker)}, String(process.pid));
setInterval(() => {}, 1000);
`,
    );
    writeFileSync(
      join(repoDir, ".env"),
      "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://cimedic_app:AppPass123456789012345678@127.0.0.1:55433/cimedic\n",
    );

    const childPidFile = join(repoDir, "data", "spawned-child.pid");
    const launcherScript = `
      import { renameSync, writeFileSync } from "node:fs";
      import { register } from "node:module";
      import { pathToFileURL } from "node:url";
      await register(
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}).href,
        pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href,
      );
      const { runQuickstart } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/control/adapters/cli/quickstart.ts"))}).href);
      await runQuickstart({
        repoDir: ${JSON.stringify(repoDir)},
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:59991" }),
        pollReady: async () => true,
        onAfterSpawnBeforePersist: (spawnedPid) => {
          const tmpFile = ${JSON.stringify(`${childPidFile}.tmp`)};
          writeFileSync(tmpFile, String(spawnedPid));
          renameSync(tmpFile, ${JSON.stringify(childPidFile)});
          // Hang right after spawn, BEFORE quickstart.pid / meta / recovery are written!
          const start = Date.now();
          while (Date.now() - start < 15000) {}
        },
      });
    `;
    const launcherPath = join(tmp("r7-01-launcher"), "launcher.mjs");
    writeFileSync(launcherPath, launcherScript);

    let launcherStderr = "";
    let launcherExited = false;
    const launcher = spawn(process.execPath, [launcherPath], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    launcher.stderr?.on("data", (chunk: Buffer | string) => {
      launcherStderr += chunk.toString();
    });
    launcher.once("exit", () => {
      launcherExited = true;
    });

    const waitDeadline = Date.now() + 8_000;
    while (!existsSync(childPidFile) && !launcherExited && Date.now() < waitDeadline) {
      await new Promise((r) => setTimeout(r, 25));
    }

    let detachedChildPid = 0;
    try {
      expect(existsSync(childPidFile), `launcher exited early without two-phase handoff hook; stderr: ${launcherStderr}`).toBe(true);
      detachedChildPid = Number(readFileSync(childPidFile, "utf8").trim());
      expect(detachedChildPid).toBeGreaterThan(0);

      // Kill launcher with REAL SIGKILL before it writes pid/meta/recovery!
      launcher.kill("SIGKILL");
      await new Promise<void>((r) => {
        if (launcherExited) r();
        else launcher.once("exit", () => r());
      });

      // Give the gated detached child up to 2s to observe release-pipe EOF and exit on its own!
      const exitDeadline = Date.now() + 2_000;
      while (isAlive(detachedChildPid) && Date.now() < exitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }

      // CRITICAL: Detached child MUST have exited cleanly on gate EOF without ever executing src/main.ts!
      expect(isAlive(detachedChildPid)).toBe(false);
      expect(existsSync(startedMarker)).toBe(false);
    } finally {
      if (!launcherExited) {
        try {
          launcher.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      if (detachedChildPid > 0) {
        try {
          process.kill(detachedChildPid, "SIGKILL");
        } catch {
          // already exited
        }
      }
      if (existsSync(startedMarker)) {
        const leakedPid = Number(readFileSync(startedMarker, "utf8").trim());
        if (leakedPid > 0) {
          try {
            process.kill(leakedPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }
  });

  it("keeps durable surviving host record intact across interrupted --stop takeover and concurrent --stop contention", async () => {
    const repoDir = tmp("r7-01-mutex-vs-surviving");
    const dataDir = join(repoDir, "data");
    mkdirSync(dataDir, { recursive: true });
    const orphanPid = 44551;
    // Only surviving lock record exists on disk (legitimate fault state from failed metadata persist)
    writeFileSync(join(dataDir, "quickstart.lock"), `surviving:${String(orphanPid)}:qs-sole-record\n`);

    // 1. Interrupted `--stop` takeover (throws during live identity inspection, simulating crash/SIGKILL mid-takeover):
    await expect(
      runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === orphanPid,
        verifyPidIdentity: () => {
          throw new Error("simulated crash mid-takeover");
        },
      }),
    ).rejects.toThrow("simulated crash mid-takeover");

    // CRITICAL: Durable surviving host record MUST STILL BE ON DISK after interrupted takeover!
    expect(existsSync(join(dataDir, "quickstart.lock"))).toBe(true);
    expect(readFileSync(join(dataDir, "quickstart.lock"), "utf8")).toContain(`surviving:${String(orphanPid)}:qs-sole-record`);

    // 2. Concurrent `--stop` while the operation mutex is actively held by another live `--stop`:
    let releaseFirstStop!: () => void;
    const firstStopHold = new Promise<void>((resolve) => {
      releaseFirstStop = resolve;
    });
    let firstStopEntered = false;
    const firstStopPromise = runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 400,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === orphanPid,
      verifyPidIdentity: () => true,
      killPid: () => {
        firstStopEntered = true;
      },
    });
    const waitStart = Date.now() + 2000;
    while (!firstStopEntered && Date.now() < waitStart) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(firstStopEntered).toBe(true);

    const concurrentStop = await runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === orphanPid || p === process.pid,
    });
    expect(concurrentStop.exitCode).toBe(1);
    expect(concurrentStop.stderr).toMatch(/already in progress/i);
    // Surviving host record MUST STILL be untouched!
    expect(existsSync(join(dataDir, "quickstart.lock"))).toBe(true);
    expect(readFileSync(join(dataDir, "quickstart.lock"), "utf8")).toContain(`surviving:${String(orphanPid)}:qs-sole-record`);
    releaseFirstStop();
    await firstStopHold;
    await firstStopPromise;

    // 3. Once the prior `--stop` releases the operation mutex, the next `--stop` STILL sees the sole surviving host record and NEVER returns `quickstart not running`!
    const nextStop = await runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === orphanPid,
    });
    expect(nextStop.exitCode).toBe(1);
    expect(nextStop.stdout).not.toContain("quickstart not running");
    expect(existsSync(join(dataDir, "quickstart.lock"))).toBe(true);
  });

  it("verifies live OS cwd and instance_id before signaling in quickstart --stop (two-checkout isolation)", async () => {
    const checkoutA = tmp("r7-01-checkout-a");
    const checkoutB = tmp("r7-01-checkout-b");
    mkdirSync(join(checkoutA, "data"), { recursive: true });
    mkdirSync(join(checkoutB, "data"), { recursive: true });
    const hostBPid = 55661;

    // Checkout A has pid + meta pointing to hostBPid whose JSON LIES `cwd: checkoutA`,
    // while live OS identity shows `cwd: checkoutB`!
    writeFileSync(join(checkoutA, "data/quickstart.pid"), `${String(hostBPid)}\n`);
    writeFileSync(
      join(checkoutA, "data/quickstart.meta.json"),
      JSON.stringify({
        pid: hostBPid,
        instance_id: "qs-inst-a",
        host_id: "qs-inst-a",
        os_start_time: "Sat Nov 28 09:00:00 2026",
        cwd: checkoutA,
      }),
    );

    const killedA: number[] = [];
    const stopWrongCwd = await runQuickstart({
      repoDir: checkoutA,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === hostBPid,
      readProcessIdentity: (p) =>
        p === hostBPid
          ? {
              command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-inst-a -- src/main.ts",
              os_start_time: "Sat Nov 28 09:00:00 2026",
              cwd: checkoutB,
            }
          : null,
      killPid: (p) => killedA.push(p),
    });
    expect(stopWrongCwd.exitCode).toBe(1);
    expect(killedA).toEqual([]);
    expect(stopWrongCwd.stderr).toMatch(/identity|cwd|checkout/i);
    expect(existsSync(join(checkoutA, "data/quickstart.pid"))).toBe(true);

    // Same checkout A, matching OS cwd, but MISMATCHED OS `--instance-id qs-inst-other` -> MUST NOT signal!
    const stopWrongInstance = await runQuickstart({
      repoDir: checkoutA,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === hostBPid,
      readProcessIdentity: (p) =>
        p === hostBPid
          ? {
              command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-inst-other -- src/main.ts",
              os_start_time: "Sat Nov 28 09:00:00 2026",
              cwd: checkoutA,
            }
          : null,
      killPid: (p) => killedA.push(p),
    });
    expect(stopWrongInstance.exitCode).toBe(1);
    expect(killedA).toEqual([]);

    // Same checkout A, matching OS cwd AND matching instance_id -> cleanly stops!
    let running = true;
    const stopMatching = await runQuickstart({
      repoDir: checkoutA,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === hostBPid && running,
      readProcessIdentity: (p) =>
        p === hostBPid
          ? {
              command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-inst-a -- src/main.ts",
              os_start_time: "Sat Nov 28 09:00:00 2026",
              cwd: checkoutA,
            }
          : null,
      killPid: (p) => {
        killedA.push(p);
        if (p === hostBPid) running = false;
      },
    });
    expect(stopMatching.exitCode, stopMatching.stderr).toBe(0);
    expect(killedA).toEqual([hostBPid]);
  });

  it("onboarding-check verifies live OS cwd before signaling orphan host even when supervisor journal falsely claims cloneDir", async () => {
    const repoDir = tmp("r7-01-onb-repo");
    const otherCheckout = tmp("r7-01-onb-other-checkout");
    const otherHost = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      cwd: otherCheckout,
      detached: true,
      stdio: "ignore",
    });
    otherHost.unref();
    const otherPid = otherHost.pid!;
    let clonePath = "";

    try {
      const res = await runOnboardingCheck({
        repoDir,
        readmeText: VALID_README,
        offline: true,
        cloneRepo: (_src, dest) => {
          clonePath = dest;
          mkdirSync(join(dest, "data"), { recursive: true });
        },
        execScript: async ({ cwd, env }) => {
          const journal = env["CIMEDIC_SUPERVISOR_HOST_RECORD"];
          if (journal) {
            // Forged/mismatched journal row falsely claims `cwd === cloneDir` for `otherCheckout`'s live host!
            appendFileSync(
              journal,
              `${JSON.stringify({ pid: otherPid, os_start_time: "OTHER_HOST_START", cwd })}\n`,
            );
          }
          return { exitCode: 0, timedOut: false, sigint: false, stdout: "ok", stderr: "" };
        },
        cleanupCompose: () => ({ status: 0 }),
        runOrphanScanCmd: () => ({ status: 0, stdout: "", stderr: "" }),
        readProcessIdentity: (p) =>
          p === otherPid
            ? {
                command: "node --experimental-strip-types src/main.ts",
                os_start_time: "OTHER_HOST_START",
                cwd: otherCheckout,
              }
            : null,
      });

      expect(res.exitCode).not.toBe(0);
      // CRITICAL: otherCheckout's live host MUST STILL BE ALIVE (OS cwd !== cloneDir!)
      expect(isAlive(otherPid)).toBe(true);
      expect(existsSync(clonePath)).toBe(true);
    } finally {
      try {
        process.kill(otherPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
  });
});
