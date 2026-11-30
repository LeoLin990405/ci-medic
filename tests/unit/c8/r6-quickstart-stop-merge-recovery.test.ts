// R6-02 (A1-2 / A2-2) Canon TDD reproduction tests:
// Inside `quickstart --stop`'s lock critical section, merge & inspect surviving lock, quickstart.pid,
// quickstart.meta.json, and quickstart.recovery.json together:
// (a) Stale dead quickstart.pid + live verified host in quickstart.meta.json or quickstart.recovery.json ->
//     signals & stops the live verified host (NEVER deletes recovery record or releases lock while live host survives).
// (b) quickstart.pid written + quickstart.meta.json missing + quickstart.recovery.json has os_start_time ->
//     merges recovery os_start_time onto the PID, verifies identity, stops host, and cleans up.
// (c) surviving lock exists alone with missing pid/meta/recovery -> retains surviving lock and exits non-zero
//     (NEVER releases lock or prints "quickstart not running").
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

describe("R6-02 (A1-2 / A2-2): atomic lock/PID/meta/recovery merge and verified stop in quickstart --stop", () => {
  it("(a) stops live verified host in quickstart.recovery.json / quickstart.meta.json even when quickstart.pid holds a dead stale PID", async () => {
    // Subcase A1: Dead stale quickstart.pid (11111) + live verified host (22222) in quickstart.recovery.json + surviving lock!
    {
      const repoDir = tmp("r6-02-stale-pid-live-recovery");
      const dataDir = join(repoDir, "data");
      mkdirSync(dataDir, { recursive: true });
      const stalePid = 11111;
      const livePid = 22222;
      writeFileSync(join(dataDir, "quickstart.pid"), `${String(stalePid)}\n`);
      writeFileSync(
        join(dataDir, "quickstart.recovery.json"),
        JSON.stringify({
          pid: livePid,
          instance_id: "qs-new",
          host_id: "qs-new",
          os_start_time: "Sat Nov 28 08:00:00 2026",
          started_at: "2026-11-28T08:00:00.000Z",
          reason: "pid write failed",
        }),
      );
      writeFileSync(join(dataDir, "quickstart.lock"), `surviving:${String(livePid)}:qs-new\n`);

      const killed: number[] = [];
      let liveRunning = true;
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid && liveRunning,
        readProcessIdentity: (p) =>
          p === livePid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-new -- src/main.ts",
                os_start_time: "Sat Nov 28 08:00:00 2026",
                cwd: repoDir,
                instance_id: "qs-new",
              }
            : null,
        killPid: (p) => {
          killed.push(p);
          if (p === livePid) liveRunning = false;
        },
      });

      expect(killed).toEqual([livePid]);
      expect(res.exitCode, res.stderr).toBe(0);
      expect(liveRunning).toBe(false);
      expect(existsSync(join(dataDir, "quickstart.lock"))).toBe(false);
      expect(existsSync(join(dataDir, "quickstart.pid"))).toBe(false);
      expect(existsSync(join(dataDir, "quickstart.recovery.json"))).toBe(false);
    }

    // Subcase A2: Dead stale quickstart.pid (11111) + live verified host (22223) in quickstart.meta.json!
    {
      const repoDir = tmp("r6-02-stale-pid-live-meta");
      const dataDir = join(repoDir, "data");
      mkdirSync(dataDir, { recursive: true });
      const stalePid = 11111;
      const livePid = 22223;
      writeFileSync(join(dataDir, "quickstart.pid"), `${String(stalePid)}\n`);
      writeFileSync(
        join(dataDir, "quickstart.meta.json"),
        JSON.stringify({
          pid: livePid,
          instance_id: "qs-meta-live",
          host_id: "qs-meta-live",
          started_at: "2026-11-28T08:01:00.000Z",
          os_start_time: "Sat Nov 28 08:01:00 2026",
        }),
      );

      const killed: number[] = [];
      let liveRunning = true;
      const res = await runQuickstart({
        repoDir,
        args: ["--stop"],
        env: {},
        stopTimeoutMs: 100,
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === livePid && liveRunning,
        readProcessIdentity: (p) =>
          p === livePid
            ? {
                command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-meta-live -- src/main.ts",
                os_start_time: "Sat Nov 28 08:01:00 2026",
                cwd: repoDir,
                instance_id: "qs-meta-live",
              }
            : null,
        killPid: (p) => {
          killed.push(p);
          if (p === livePid) liveRunning = false;
        },
      });

      expect(killed).toEqual([livePid]);
      expect(res.exitCode, res.stderr).toBe(0);
      expect(liveRunning).toBe(false);
      expect(existsSync(join(dataDir, "quickstart.pid"))).toBe(false);
      expect(existsSync(join(dataDir, "quickstart.meta.json"))).toBe(false);
    }
  });

  it("(b) merges recovery os_start_time when quickstart.pid exists without quickstart.meta.json, verifying and stopping the host", async () => {
    const repoDir = tmp("r6-02-pid-without-meta-merged-recovery");
    const dataDir = join(repoDir, "data");
    mkdirSync(dataDir, { recursive: true });
    const hostPid = 33331;
    writeFileSync(join(dataDir, "quickstart.pid"), `${String(hostPid)}\n`);
    // quickstart.meta.json is missing because meta write failed!
    writeFileSync(
      join(dataDir, "quickstart.recovery.json"),
      JSON.stringify({
        pid: hostPid,
        instance_id: "qs-merge",
        host_id: "qs-merge",
        os_start_time: "Sat Nov 28 08:02:00 2026",
        started_at: "2026-11-28T08:02:00.000Z",
        reason: "meta write failed",
      }),
    );
    writeFileSync(join(dataDir, "quickstart.lock"), `surviving:${String(hostPid)}:qs-merge\n`);

    const killed: number[] = [];
    let running = true;
    const res = await runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === hostPid && running,
      readProcessIdentity: (p) =>
        p === hostPid
          ? {
              command: "node --experimental-strip-types scripts/quickstart-host-gate.mjs --instance-id qs-merge -- src/main.ts",
              os_start_time: "Sat Nov 28 08:02:00 2026",
              cwd: repoDir,
              instance_id: "qs-merge",
            }
          : null,
      killPid: (p) => {
        killed.push(p);
        if (p === hostPid) running = false;
      },
    });

    expect(killed).toEqual([hostPid]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(existsSync(join(dataDir, "quickstart.lock"))).toBe(false);
    expect(existsSync(join(dataDir, "quickstart.pid"))).toBe(false);
    expect(existsSync(join(dataDir, "quickstart.recovery.json"))).toBe(false);
  });

  it("(c) retains surviving lock and exits non-zero when surviving lock exists alone without verifiable pid/meta/recovery records", async () => {
    const repoDir = tmp("r6-02-surviving-lock-alone");
    const dataDir = join(repoDir, "data");
    mkdirSync(dataDir, { recursive: true });
    const orphanPid = 44441;
    writeFileSync(join(dataDir, "quickstart.lock"), `surviving:${String(orphanPid)}:qs-lost\n`);

    const killed: number[] = [];
    const res = await runQuickstart({
      repoDir,
      args: ["--stop"],
      env: {},
      stopTimeoutMs: 100,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p) => p === orphanPid,
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 08:03:00 2026" }),
      killPid: (p) => {
        killed.push(p);
      },
    });

    expect(killed).toEqual([]);
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toContain("quickstart not running");
    expect(existsSync(join(dataDir, "quickstart.lock"))).toBe(true);
    expect(readFileSync(join(dataDir, "quickstart.lock"), "utf8").trim()).toBe(`surviving:${String(orphanPid)}:qs-lost`);
  });
});
