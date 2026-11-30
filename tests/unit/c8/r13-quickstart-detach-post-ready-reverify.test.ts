// R13-05 (A1 #4) Canon TDD reproduction tests:
// 1. In `quickstart --detach`, AFTER `pollReady` succeeds and BEFORE returning exit 0, re-verify that
//    `<repoDir>/data` still matches the pinned `(dev, ino)` AND still contains the owned `quickstart.pid`
//    + `quickstart.meta.json`. If `data/` was replaced with an empty directory (or symlink) or stop records
//    vanished during `/readyz`, immediately terminate the spawned host via its held handle, make ZERO writes
//    to the swapped directory, and exit 1 (never returning 0 while leaving an untracked live host).
// 2. Bind durable recoverable host identity OUTSIDE `data/` (anchored to `repoDir` root) so that when a
//    host survives a `data/` replacement during `/readyz` (kill unconfirmed) OR when `data/` is replaced by
//    an empty directory AFTER `--detach` succeeded, subsequent `quickstart --stop` still discovers, verifies,
//    and stops the live host (NEVER reporting `quickstart not running` with exit 0) and a second launch is
//    refused.
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function writeMinimalEnv(repoDir: string): void {
  writeFileSync(
    join(repoDir, ".env"),
    "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://cimedic_app:AppPass123456789012345678@127.0.0.1:55433/cimedic\n",
  );
}

describe("R13-05 (A1 #4): quickstart --detach post-ready re-verification and data/-swap resilient recovery", () => {
  it("re-verifies pinned data/ and stop records after pollReady before exiting 0, terminating the spawned host via held handle and exiting 1 if data/ is swapped during readiness wait", async () => {
    // Subcase A: `data/` is replaced by a brand-new empty directory DURING `pollReady`, and the host
    // exits cleanly when terminated via its held handle -> MUST kill host, leave swapped `data/` untouched,
    // and return exitCode 1 (NEVER exitCode 0!).
    const repoA = tmp("r13-05-swap-during-readyz");
    writeMinimalEnv(repoA);
    mkdirSync(join(repoA, "data"), { recursive: true });
    const hostPidA = 61501;
    const osStartA = "Sat Nov 28 16:40:00 2026";
    let aliveA = true;
    let releasedA = false;
    const handleSignalsA: Array<string | number | undefined> = [];

    const resA = await runQuickstart({
      repoDir: repoA,
      args: ["--detach"],
      env: {},
      stopTimeoutMs: 120,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: hostPidA,
        releaseStart: () => {
          releasedA = true;
        },
        kill: (sig) => {
          handleSignalsA.push(sig);
          aliveA = false;
        },
        waitExit: async () => !aliveA,
      }),
      readProcessIdentity: (p) =>
        p === hostPidA && aliveA
          ? { command: "node src/main.ts", os_start_time: osStartA, cwd: repoA }
          : null,
      isPidAlive: (p) => p === hostPidA && aliveA,
      pollReady: async () => {
        // Race window AFTER pid/meta write and releaseStart, DURING /readyz polling:
        // Move original `data/` aside and replace with a fresh empty ordinary directory!
        renameSync(join(repoA, "data"), join(repoA, "data-original"));
        mkdirSync(join(repoA, "data"), { recursive: true });
        return true;
      },
    });

    expect(releasedA).toBe(true);
    expect(resA.exitCode, "quickstart --detach MUST exit 1 when data/ was swapped during pollReady").toBe(1);
    expect(handleSignalsA).toContain("SIGTERM");
    expect(aliveA, "live spawned host MUST be terminated before returning").toBe(false);
    // ZERO files written into the swapped empty `data/` directory!
    expect(readdirSync(join(repoA, "data"))).toEqual([]);

    // Subcase B: `data/` is NOT swapped, but `data/quickstart.pid` is deleted during `pollReady` ->
    // MUST also detect missing stop record, terminate host, and exit 1!
    const repoB = tmp("r13-05-pid-deleted-during-readyz");
    writeMinimalEnv(repoB);
    mkdirSync(join(repoB, "data"), { recursive: true });
    const hostPidB = 61502;
    const osStartB = "Sat Nov 28 16:40:05 2026";
    let aliveB = true;
    const handleSignalsB: Array<string | number | undefined> = [];

    const resB = await runQuickstart({
      repoDir: repoB,
      args: ["--detach"],
      env: {},
      stopTimeoutMs: 120,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: hostPidB,
        kill: (sig) => {
          handleSignalsB.push(sig);
          aliveB = false;
        },
        waitExit: async () => !aliveB,
      }),
      readProcessIdentity: (p) =>
        p === hostPidB && aliveB
          ? { command: "node src/main.ts", os_start_time: osStartB, cwd: repoB }
          : null,
      isPidAlive: (p) => p === hostPidB && aliveB,
      pollReady: async () => {
        renameSync(join(repoB, "data", "quickstart.pid"), join(repoB, "moved-pid"));
        return true;
      },
    });

    expect(resB.exitCode, "quickstart --detach MUST exit 1 when quickstart.pid vanishes during pollReady").toBe(1);
    expect(handleSignalsB).toContain("SIGTERM");
    expect(aliveB).toBe(false);
  });

  it("preserves durable recoverable host identity outside data/ so quickstart --stop still discovers and stops a live host after data/ is replaced by an empty directory", async () => {
    // Subcase A: `data/` is swapped during `pollReady` AND host initially resists kill during `--detach`:
    // `--detach` exits 1 while keeping root-bound recovery identity; subsequent `quickstart --stop`
    // against the empty `data/` MUST discover, verify, and stop the surviving host (never reporting `not running`).
    const repoA = tmp("r13-05-surviving-after-swap");
    writeMinimalEnv(repoA);
    mkdirSync(join(repoA, "data"), { recursive: true });
    const hostPidA = 61503;
    const osStartA = "Sat Nov 28 16:41:00 2026";
    let aliveA = true;
    let recordedInstanceIdA = "";

    const startA = await runQuickstart({
      repoDir: repoA,
      args: ["--detach"],
      env: {},
      stopTimeoutMs: 80,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: hostPidA,
        kill: () => {
          // Survives initial SIGTERM+SIGKILL during detach teardown
        },
        waitExit: async () => false,
      }),
      readProcessIdentity: (p) =>
        p === hostPidA && aliveA
          ? {
              command: "node scripts/quickstart-host-gate.mjs src/main.ts",
              instance_id: recordedInstanceIdA,
              os_start_time: osStartA,
              cwd: repoA,
            }
          : null,
      isPidAlive: (p) => p === hostPidA && aliveA,
      pollReady: async (_url, _ms, instId) => {
        recordedInstanceIdA = instId ?? "";
        renameSync(join(repoA, "data"), join(repoA, "data-original"));
        mkdirSync(join(repoA, "data"), { recursive: true });
        return true;
      },
    });

    expect(startA.exitCode).toBe(1);
    expect(readdirSync(join(repoA, "data"))).toEqual([]);

    // A second `--detach` MUST be refused while the surviving host is still alive!
    let secondSpawnA = 0;
    const retryA = await runQuickstart({
      repoDir: repoA,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => {
        secondSpawnA += 1;
        return { pid: 61599, kill: () => {}, waitExit: async () => true };
      },
      readProcessIdentity: (p) =>
        p === hostPidA && aliveA
          ? {
              command: "node scripts/quickstart-host-gate.mjs src/main.ts",
              instance_id: recordedInstanceIdA,
              os_start_time: osStartA,
              cwd: repoA,
            }
          : null,
      isPidAlive: (p) => p === hostPidA && aliveA,
      pollReady: async () => true,
    });
    expect(retryA.exitCode).toBe(1);
    expect(secondSpawnA).toBe(0);

    // Subsequent `quickstart --stop` against the empty swapped `data/` MUST stop `hostPidA`!
    const stopSignalsA: Array<{ pid: number; sig: string | number | undefined }> = [];
    const stopA = await runQuickstart({
      repoDir: repoA,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 200,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      readProcessIdentity: (p) =>
        p === hostPidA && aliveA
          ? {
              command: "node scripts/quickstart-host-gate.mjs src/main.ts",
              instance_id: recordedInstanceIdA,
              os_start_time: osStartA,
              cwd: repoA,
            }
          : null,
      isPidAlive: (p) => p === hostPidA && aliveA,
      killPid: (p, sig) => {
        stopSignalsA.push({ pid: p, sig });
        if (p === hostPidA) aliveA = false;
      },
    });

    expect(stopA.exitCode).toBe(0);
    expect(stopA.stdout).not.toMatch(/not running/i);
    expect(stopA.stdout).toMatch(new RegExp(`stopped quickstart host.*${String(hostPidA)}`));
    expect(stopSignalsA.some((s) => s.pid === hostPidA && s.sig === "SIGTERM")).toBe(true);
    expect(aliveA).toBe(false);

    // Subcase B: `quickstart --detach` succeeds cleanly (exit 0), THEN `data/` is replaced by an empty
    // directory while the host is still running -> `quickstart --stop` MUST STILL find & stop the host!
    const repoB = tmp("r13-05-swap-after-detach-ok");
    writeMinimalEnv(repoB);
    mkdirSync(join(repoB, "data"), { recursive: true });
    const hostPidB = 61504;
    const osStartB = "Sat Nov 28 16:42:00 2026";
    let aliveB = true;
    let recordedInstanceIdB = "";

    const startB = await runQuickstart({
      repoDir: repoB,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: hostPidB,
        kill: () => {
          aliveB = false;
        },
        waitExit: async () => !aliveB,
      }),
      readProcessIdentity: (p) =>
        p === hostPidB && aliveB
          ? {
              command: "node scripts/quickstart-host-gate.mjs src/main.ts",
              instance_id: recordedInstanceIdB,
              os_start_time: osStartB,
              cwd: repoB,
            }
          : null,
      isPidAlive: (p) => p === hostPidB && aliveB,
      pollReady: async (_url, _ms, instId) => {
        recordedInstanceIdB = instId ?? "";
        return true;
      },
    });
    expect(startB.exitCode).toBe(0);
    expect(existsSync(join(repoB, "data", "quickstart.pid"))).toBe(true);

    // Now swap `data/` with a brand-new empty directory AFTER `--detach` succeeded!
    renameSync(join(repoB, "data"), join(repoB, "data-original"));
    mkdirSync(join(repoB, "data"), { recursive: true });

    const stopSignalsB: Array<{ pid: number; sig: string | number | undefined }> = [];
    const stopB = await runQuickstart({
      repoDir: repoB,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 200,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      readProcessIdentity: (p) =>
        p === hostPidB && aliveB
          ? {
              command: "node scripts/quickstart-host-gate.mjs src/main.ts",
              instance_id: recordedInstanceIdB,
              os_start_time: osStartB,
              cwd: repoB,
            }
          : null,
      isPidAlive: (p) => p === hostPidB && aliveB,
      killPid: (p, sig) => {
        stopSignalsB.push({ pid: p, sig });
        if (p === hostPidB) aliveB = false;
      },
    });

    expect(stopB.exitCode).toBe(0);
    expect(stopB.stdout).not.toMatch(/not running/i);
    expect(stopB.stdout).toMatch(new RegExp(`stopped quickstart host.*${String(hostPidB)}`));
    expect(stopSignalsB.some((s) => s.pid === hostPidB && s.sig === "SIGTERM")).toBe(true);
    expect(aliveB).toBe(false);

    // Second `--stop` AFTER host is stopped & cleaned up now cleanly reports `quickstart not running`!
    const stopB2 = await runQuickstart({
      repoDir: repoB,
      args: ["--stop"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      readProcessIdentity: () => null,
      isPidAlive: () => false,
    });
    expect(stopB2.exitCode).toBe(0);
    expect(stopB2.stdout).toMatch(/quickstart not running/i);
  });
});
