// R15-02 (A1 C2 / A2 #2) Canon TDD regression tests:
// 1. When `<repoDir>/.quickstart-recovery.json` is replaced by a symlink while `data/quickstart.{pid,meta.json}`
//    are healthy, `quickstart --detach` still fails closed, while `quickstart --stop` records the symlink corruption,
//    verifies OS identity from `data/`, stops the live host, preserves the symlink & victim file untouched, and exits 1.
// 2. When `<repoDir>/.quickstart.op.lock` or `<repoDir>/.quickstart.op.flock` is a symlink while `data/` is healthy,
//    `quickstart --stop` records the root mutex symlink corruption, still verifies & stops the live host via `data/`,
//    preserves the symlink & victim file untouched, and exits 1.
// 3. When multiple metadata records for the same PID disagree on `os_start_time` or `instance_id`, `--stop`
//    evaluates each concrete candidate against live OS identity (`os_start_time`, `cwd`, `instance_id`):
//    - Exactly ONE consistent verified identity -> stops that live host, preserves conflicting files, exits 1.
//    - Zero matches (or >1 distinct conflicting matches) -> sends 0 signals, preserves conflicting files, exits 1.
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function seedHealthyDataHost(
  repoDir: string,
  pid: number,
  instanceId: string,
  osStartTime: string,
): { dataDir: string } {
  const dataDir = join(repoDir, "data");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "quickstart.pid"), `${String(pid)}\n`);
  writeFileSync(
    join(dataDir, "quickstart.meta.json"),
    JSON.stringify({
      schema_version: 2,
      pid,
      instance_id: instanceId,
      host_id: instanceId,
      started_at: "2026-11-28T10:00:00.000Z",
      os_start_time: osStartTime,
      cwd: repoDir,
    }),
  );
  return { dataDir };
}

describe("R15-02 (A1 C2 / A2 #2): quickstart --stop resilience on root symlinks and per-record conflict arbitration", () => {
  it("stops a verified live host from healthy data/ even when .quickstart-recovery.json is a symlink (while start still fails closed)", async () => {
    const base = tmp("r15-02-root-rec-symlink");
    const repoDir = join(base, "repo");
    const victimFile = join(base, "victim-root-rec.txt");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(victimFile, "OUTSIDE_VICTIM_CONTENT\n");

    const livePid = 45101;
    const instanceId = "qs-r15-root-rec";
    const osStartTime = "Sat Nov 28 10:15:00 2026";
    seedHealthyDataHost(repoDir, livePid, instanceId, osStartTime);

    const rootRecLink = join(repoDir, ".quickstart-recovery.json");
    symlinkSync(victimFile, rootRecLink);

    // Start (--detach) MUST still fail closed on symlinked .quickstart-recovery.json.
    let spawnCalled = false;
    const startRes = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnProcess: (() => {
        spawnCalled = true;
        throw new Error("spawnProcess must not be called");
      }) as NonNullable<Parameters<typeof runQuickstart>[0]["spawnProcess"]>,
    });
    expect(startRes.exitCode).toBe(1);
    expect(startRes.stderr).toMatch(/symlink/i);
    expect(spawnCalled).toBe(false);

    // Stop (--stop) MUST NOT exit early: it MUST inspect data/, verify & stop livePid, preserve symlink & victim, and exit 1.
    let running = true;
    const signals: Array<{ pid: number; signal: string }> = [];
    const stopRes = await runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 150,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === livePid && running,
      readProcessIdentity: (p) =>
        p === livePid && running
          ? {
              command: `node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id ${instanceId} -- src/main.ts`,
              os_start_time: osStartTime,
              cwd: repoDir,
              instance_id: instanceId,
            }
          : null,
      killPid: (p, sig) => {
        signals.push({ pid: p, signal: sig });
        if (p === livePid) running = false;
      },
    });

    expect(signals, "symlinked .quickstart-recovery.json must NOT prevent stopping verified live host via data/").toEqual([
      { pid: livePid, signal: "SIGTERM" },
    ]);
    expect(running).toBe(false);
    expect(stopRes.exitCode).toBe(1);
    expect(stopRes.stderr).toMatch(/symlink/i);
    expect(lstatSync(rootRecLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(victimFile, "utf8")).toBe("OUTSIDE_VICTIM_CONTENT\n");
  });

  it("stops a verified live host from healthy data/ even when .quickstart.op.lock or .quickstart.op.flock is a symlink", async () => {
    for (const rootLockName of [".quickstart.op.lock", ".quickstart.op.flock"] as const) {
      const base = tmp(`r15-02-root-lock-sym-${rootLockName.replace(/\./g, "-")}`);
      const repoDir = join(base, "repo");
      const victimFile = join(base, "victim-op-lock.txt");
      mkdirSync(repoDir, { recursive: true });
      writeFileSync(victimFile, "VICTIM_OP_LOCK\n");

      const livePid = 45201;
      const instanceId = `qs-r15-${rootLockName}`;
      const osStartTime = "Sat Nov 28 10:20:00 2026";
      seedHealthyDataHost(repoDir, livePid, instanceId, osStartTime);

      const lockLink = join(repoDir, rootLockName);
      symlinkSync(victimFile, lockLink);

      let running = true;
      const signals: Array<{ pid: number; signal: string }> = [];
      const stopRes = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid && running,
        readProcessIdentity: (p) =>
          p === livePid && running
            ? {
                command: `node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id ${instanceId} -- src/main.ts`,
                os_start_time: osStartTime,
                cwd: repoDir,
                instance_id: instanceId,
              }
            : null,
        killPid: (p, sig) => {
          signals.push({ pid: p, signal: sig });
          if (p === livePid) running = false;
        },
      });

      if (rootLockName === ".quickstart.op.flock") {
        // R18-04: repo-root authoritative flock symlink MUST NOT allow data-only fallback stop signals.
        expect(signals, `symlinked ${rootLockName} must emit 0 signals without dual verified flock mutexes`).toEqual([]);
        expect(running).toBe(true);
      } else {
        expect(signals, `symlinked ${rootLockName} must NOT prevent stopping verified live host via data/`).toEqual([
          { pid: livePid, signal: "SIGTERM" },
        ]);
        expect(running).toBe(false);
      }
      expect(stopRes.exitCode).toBe(1);
      expect(stopRes.stderr).toMatch(/symlink/i);
      expect(lstatSync(lockLink).isSymbolicLink()).toBe(true);
      expect(readFileSync(victimFile, "utf8")).toBe("VICTIM_OP_LOCK\n");
    }
  });

  it("arbitrates conflicting per-PID records against live OS identity: stops unique verified match while refusing 0-match or ambiguous conflicts", async () => {
    const livePid = 45301;
    const realStart = "Sat Nov 28 10:30:00 2026";
    const fakeStart = "Sat Nov 28 09:00:00 2026";

    // Subcase A: Conflicting os_start_time + instance_id where data/quickstart.meta.json UNIQUELY matches live OS host.
    {
      const repoDir = tmp("r15-02-conflict-unique-match");
      seedHealthyDataHost(repoDir, livePid, "qs-real-host", realStart);
      const rootRecPath = join(repoDir, ".quickstart-recovery.json");
      writeFileSync(
        rootRecPath,
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-stale-conflict",
          host_id: "qs-stale-conflict",
          os_start_time: fakeStart,
          started_at: "2026-11-28T09:00:00.000Z",
          cwd: repoDir,
          reason: "stale conflicting record",
        }),
      );

      let running = true;
      const signals: Array<{ pid: number; signal: string }> = [];
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid && running,
        readProcessIdentity: (p) =>
          p === livePid && running
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-real-host -- src/main.ts",
                os_start_time: realStart,
                cwd: repoDir,
                instance_id: "qs-real-host",
              }
            : null,
        killPid: (p, sig) => {
          signals.push({ pid: p, signal: sig });
          // Require SIGKILL escalation on first SIGTERM to prove escalation also checks the matched candidate!
          if (p === livePid && sig === "SIGKILL") running = false;
        },
      });

      expect(signals, "conflicting metadata with a unique verified live OS match MUST still stop that live host").toEqual([
        { pid: livePid, signal: "SIGTERM" },
        { pid: livePid, signal: "SIGKILL" },
      ]);
      expect(running).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/conflicting/i);
      // All conflicting metadata files MUST be preserved untouched for operator forensics!
      expect(existsSync(join(repoDir, "data/quickstart.pid"))).toBe(true);
      expect(existsSync(join(repoDir, "data/quickstart.meta.json"))).toBe(true);
      expect(existsSync(rootRecPath)).toBe(true);
    }

    // Subcase B: Conflicting records where ZERO candidates match the live OS process -> 0 signals, files preserved, exit 1.
    {
      const repoDir = tmp("r15-02-conflict-zero-match");
      seedHealthyDataHost(repoDir, livePid, "qs-cand-a", realStart);
      writeFileSync(
        join(repoDir, "data/quickstart.recovery.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-cand-b",
          os_start_time: fakeStart,
          started_at: "2026-11-28T09:00:00.000Z",
          cwd: repoDir,
          reason: "conflicting candidate b",
        }),
      );

      const signals: Array<{ pid: number; signal: string }> = [];
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid,
        readProcessIdentity: (p) =>
          p === livePid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-unrelated -- src/main.ts",
                os_start_time: "Sat Nov 28 11:59:59 2026",
                cwd: repoDir,
                instance_id: "qs-unrelated",
              }
            : null,
        killPid: (p, sig) => signals.push({ pid: p, signal: sig }),
      });

      expect(signals).toEqual([]);
      expect(res.exitCode).toBe(1);
      expect(existsSync(join(repoDir, "data/quickstart.meta.json"))).toBe(true);
      expect(existsSync(join(repoDir, "data/quickstart.recovery.json"))).toBe(true);
    }

    // Subcase C: Custom verifier accepts >1 distinct conflicting identities -> ambiguous, 0 signals, exit 1.
    {
      const repoDir = tmp("r15-02-conflict-ambiguous-match");
      seedHealthyDataHost(repoDir, livePid, "qs-amb-a", realStart);
      writeFileSync(
        join(repoDir, "data/quickstart.recovery.json"),
        JSON.stringify({
          schema_version: 2,
          pid: livePid,
          instance_id: "qs-amb-b",
          os_start_time: fakeStart,
          started_at: "2026-11-28T09:00:00.000Z",
          cwd: repoDir,
          reason: "ambiguous candidate b",
        }),
      );

      const signals: Array<{ pid: number; signal: string }> = [];
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid,
        verifyPidIdentity: () => true,
        killPid: (p, sig) => signals.push({ pid: p, signal: sig }),
      });

      expect(signals).toEqual([]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/conflicting|ambiguous/i);
    }
  });
});
