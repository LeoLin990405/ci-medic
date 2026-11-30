// R16-03 (A1 C3 / A2 #4) Canon TDD reproduction tests:
// 1. Once `--stop` acquires the authoritative repo-root lifecycle mutex (`.quickstart.op.flock`),
//    a legacy `data/quickstart.lock` containing an unverified live PID (`kind: "normal"`, e.g. PID reused
//    by an unrelated process) MUST NOT early-return with 0 signals: `--stop` records the unverified legacy
//    lock anomaly, preserves `data/quickstart.lock` untouched, STILL verifies & stops the real live host
//    from healthy metadata (`quickstart.pid`/`meta.json` or `.quickstart-recovery.json`), never signals
//    the unrelated PID, and exits 1.
// 2. Under `data/`, per-file symlink checks MUST anchor `boundDataDir` and reject ONLY the symlinked
//    files (preserving symlinks & outside victims untouched): even when root `.quickstart-recovery.json`
//    AND a single sibling in `data/` (e.g. `data/quickstart.recovery.json`, `data/quickstart.lock`, or
//    `data/quickstart.op.lock`) are simultaneously corrupted/symlinked, `--stop` STILL reads healthy
//    `data/quickstart.pid` + `data/quickstart.meta.json`, verifies & stops the live host, and exits 1.
// 3. When a REAL concurrent lifecycle operation holds `.quickstart.op.flock`, `--stop` still fails closed
//    immediately with 0 signals and exit 1.
import { lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

function writeMinimalEnv(repoDir: string): void {
  writeFileSync(
    join(repoDir, ".env"),
    [
      "DATABASE_URL=postgres://app:pw@127.0.0.1:5432/cimedic",
      "CIMEDIC_TOKEN_OPERATOR=tok_op_r16_03",
      "CIMEDIC_TOKEN_APPROVER=tok_ap_r16_03",
      "CIMEDIC_TOKEN_ADMIN=tok_ad_r16_03",
      "CIMEDIC_TOKEN_VIEWER=tok_vw_r16_03",
    ].join("\n") + "\n",
  );
}

async function startTrackedDetachedHost(
  prefix: string,
  hostPid: number,
  osStart: string,
): Promise<{
  repoDir: string;
  hostPid: number;
  osStart: string;
  getInstanceId: () => string;
  getAlive: () => boolean;
  setAlive: (v: boolean) => void;
}> {
  const repoDir = tmp(prefix);
  writeMinimalEnv(repoDir);
  mkdirSync(join(repoDir, "data"), { recursive: true });
  let alive = true;
  let instanceId = "";

  const startRes = await runQuickstart({
    repoDir,
    args: ["--detach"],
    env: {},
    stopTimeoutMs: 150,
    validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
    spawnHost: (childEnv) => {
      instanceId = childEnv["CIMEDIC_HOST_ID"] ?? "";
      return {
        pid: hostPid,
        kill: () => {
          alive = false;
        },
        waitExit: async () => !alive,
      };
    },
    readProcessIdentity: (p) =>
      p === hostPid && alive
        ? { command: "node src/main.ts", os_start_time: osStart, cwd: repoDir, instance_id: instanceId }
        : null,
    isPidAlive: (p) => p === hostPid && alive,
    pollReady: async () => true,
  });
  expect(startRes.exitCode, startRes.stderr).toBe(0);
  expect(instanceId.length).toBeGreaterThan(0);
  return {
    repoDir,
    hostPid,
    osStart,
    getInstanceId: () => instanceId,
    getAlive: () => alive,
    setAlive: (v) => {
      alive = v;
    },
  };
}

describe("R16-03 (A1 C3 / A2 #4): quickstart --stop legacy quickstart.lock resilience & per-file anchored data/ validation", () => {
  it("does not allow an unverified live PID in legacy data/quickstart.lock (reused PID) to block --stop once the authoritative root mutex is held, stopping the verified real host and preserving the lock anomaly", async () => {
    const fx = await startTrackedDetachedHost("r16-03-legacy-lock", 63101, "Sat Nov 28 20:00:01 2026");
    const reusedUnrelatedPid = 77777;
    const legacyLockPath = join(fx.repoDir, "data", "quickstart.lock");
    const legacyLockContent = `${String(reusedUnrelatedPid)}:legacy-stale-token\n`;
    writeFileSync(legacyLockPath, legacyLockContent);

    const signals: Array<{ pid: number; sig: string }> = [];
    const stopRes = await runQuickstart({
      repoDir: fx.repoDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 150,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      readProcessIdentity: (p) => {
        if (p === fx.hostPid && fx.getAlive()) {
          return {
            command: "node src/main.ts",
            os_start_time: fx.osStart,
            cwd: fx.repoDir,
            instance_id: fx.getInstanceId(),
          };
        }
        if (p === reusedUnrelatedPid) {
          return {
            command: "/usr/bin/unrelated-daemon --serve",
            os_start_time: "Sat Nov 28 20:05:00 2026",
            cwd: "/tmp",
          };
        }
        return null;
      },
      isPidAlive: (p) => (p === fx.hostPid && fx.getAlive()) || p === reusedUnrelatedPid,
      killPid: (p, sig) => {
        signals.push({ pid: p, sig });
        if (p === fx.hostPid) fx.setAlive(false);
      },
    });

    expect(
      signals,
      "legacy quickstart.lock with reused live PID MUST NOT block --stop from signaling the verified real host",
    ).toEqual([{ pid: fx.hostPid, sig: "SIGTERM" }]);
    expect(fx.getAlive()).toBe(false);
    expect(stopRes.exitCode, "unverified legacy lock anomaly must still report exit 1").toBe(1);
    expect(stopRes.stderr).toMatch(/quickstart\.lock/i);
    expect(readFileSync(legacyLockPath, "utf8"), "legacy quickstart.lock must be preserved byte-for-byte").toBe(
      legacyLockContent,
    );
  });

  it("stops the verified live host using healthy data/quickstart.pid + data/quickstart.meta.json even when root .quickstart-recovery.json AND a single sibling file in data/ are simultaneously symlinked/corrupted", async () => {
    const scenarios = [
      { label: "symlinked-data-recovery", badDataFile: "quickstart.recovery.json", corruptRootMode: "symlink" as const },
      { label: "symlinked-data-lock", badDataFile: "quickstart.lock", corruptRootMode: "malformed" as const },
      { label: "symlinked-data-op-lock", badDataFile: "quickstart.op.lock", corruptRootMode: "symlink" as const },
    ];

    for (let idx = 0; idx < scenarios.length; idx += 1) {
      const sc = scenarios[idx]!;
      const fx = await startTrackedDetachedHost(
        `r16-03-perfile-${sc.label}`,
        63200 + idx,
        `Sat Nov 28 20:10:0${String(idx)} 2026`,
      );
      const outside = tmp(`r16-03-outside-${sc.label}`);
      const victimData = join(outside, "victim-data.txt");
      const victimRoot = join(outside, "victim-root.txt");
      writeFileSync(victimData, "untouched-data-victim\n");
      writeFileSync(victimRoot, "untouched-root-victim\n");

      // Corrupt/symlink root `.quickstart-recovery.json` so root recovery cannot help
      const rootRecPath = join(fx.repoDir, ".quickstart-recovery.json");
      rmSync(rootRecPath, { force: true });
      if (sc.corruptRootMode === "symlink") {
        symlinkSync(victimRoot, rootRecPath);
      } else {
        writeFileSync(rootRecPath, "{not valid json\n");
      }

      // Symlink a SINGLE sibling file under `data/` while keeping `quickstart.pid` + `quickstart.meta.json` healthy!
      const badDataPath = join(fx.repoDir, "data", sc.badDataFile);
      rmSync(badDataPath, { force: true });
      symlinkSync(victimData, badDataPath);

      const signals: Array<{ pid: number; sig: string }> = [];
      const stopRes = await runQuickstart({
        repoDir: fx.repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        readProcessIdentity: (p) =>
          p === fx.hostPid && fx.getAlive()
            ? {
                command: "node src/main.ts",
                os_start_time: fx.osStart,
                cwd: fx.repoDir,
                instance_id: fx.getInstanceId(),
              }
            : null,
        isPidAlive: (p) => p === fx.hostPid && fx.getAlive(),
        killPid: (p, sig) => {
          signals.push({ pid: p, sig });
          if (p === fx.hostPid) fx.setAlive(false);
        },
      });

      expect(
        signals,
        `${sc.label}: single symlinked data/${sc.badDataFile} + broken root recovery MUST NOT discard healthy data/quickstart.pid + meta.json`,
      ).toEqual([{ pid: fx.hostPid, sig: "SIGTERM" }]);
      expect(fx.getAlive()).toBe(false);
      expect(stopRes.exitCode).toBe(1);
      expect(readFileSync(victimData, "utf8")).toBe("untouched-data-victim\n");
      expect(readFileSync(victimRoot, "utf8")).toBe("untouched-root-victim\n");
      expect(lstatSync(badDataPath).isSymbolicLink()).toBe(true);
      if (sc.corruptRootMode === "symlink") {
        expect(lstatSync(rootRecPath).isSymbolicLink()).toBe(true);
      }
    }
  });

  it("still refuses to race when a real concurrent lifecycle operation holds the authoritative .quickstart.op.flock mutex", async () => {
    const fx = await startTrackedDetachedHost("r16-03-real-flock", 63301, "Sat Nov 28 20:15:00 2026");
    const flockPath = join(fx.repoDir, ".quickstart.op.flock");
    const holder = new DatabaseSync(flockPath);
    holder.exec("PRAGMA busy_timeout = 0;");
    holder.exec("BEGIN EXCLUSIVE;");
    try {
      const signals: Array<{ pid: number; sig: string }> = [];
      const stopRes = await runQuickstart({
        repoDir: fx.repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 150,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: () => true,
        verifyPidIdentity: () => true,
        killPid: (p, sig) => {
          signals.push({ pid: p, sig });
        },
      });
      expect(stopRes.exitCode).toBe(1);
      expect(stopRes.stderr).toMatch(/already in progress/i);
      expect(signals).toEqual([]);
    } finally {
      try {
        holder.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      holder.close();
    }
  });
});
