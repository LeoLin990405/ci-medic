// R5-03 (A1 C3 / A2 C6) Canon TDD reproduction tests:
// - When terminateSpawnedHost() returns false (both SIGTERM and SIGKILL waits fail to confirm exit) on !ready,
//   metadata write failure, or missing os_start_time, quickstart MUST retain quickstart.lock and verifiable
//   recovery metadata (never deleting pidfile/meta or releasing lock) and MUST refuse a second launch.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

describe("R5-03 (A1 C3 / A2 C6): retain quickstart.lock and verifiable recovery state when terminateSpawnedHost returns false", () => {
  it("retains quickstart.lock, pid/meta, and recovery record on !ready when SIGTERM+SIGKILL waits both return false, refusing a second start", async () => {
    const repoDir = tmp("r5-03-unready-surviving");
    writeMinimalEnv(repoDir);
    const signals: Array<string | number | undefined> = [];
    const survivingPid = 51501;

    const res1 = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      stopTimeoutMs: 60,
      readyTimeoutMs: 60,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: survivingPid,
        kill: (sig) => {
          signals.push(sig);
        },
        waitExit: async () => false, // BOTH SIGTERM and SIGKILL waits fail to confirm exit!
      }),
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 07:00:00 2026" }),
      isPidAlive: (p) => p === survivingPid,
      verifyListenerPid: () => true,
      pollReady: async () => false,
    });

    expect(res1.exitCode).toBe(1);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(join(repoDir, "data/quickstart.lock"))).toBe(true);
    expect(existsSync(join(repoDir, "data/quickstart.pid"))).toBe(true);
    expect(existsSync(join(repoDir, "data/quickstart.meta.json"))).toBe(true);
    expect(existsSync(join(repoDir, "data/quickstart.recovery.json"))).toBe(true);

    const rec = JSON.parse(readFileSync(join(repoDir, "data/quickstart.recovery.json"), "utf8")) as Record<string, unknown>;
    expect(rec["pid"]).toBe(survivingPid);
    expect(rec["os_start_time"]).toBe("Sat Nov 28 07:00:00 2026");
    expect(typeof rec["instance_id"]).toBe("string");

    // Second start attempt MUST be refused with 0 spawns!
    let secondSpawns = 0;
    const res2 = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => {
        secondSpawns += 1;
        return { pid: 51502, kill: () => {}, waitExit: async () => true };
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 07:00:01 2026" }),
      isPidAlive: (p) => p === survivingPid,
      verifyListenerPid: () => true,
      pollReady: async () => true,
    });
    expect(res2.exitCode).toBe(1);
    expect(secondSpawns).toBe(0);
  });

  it("retains quickstart.lock, preserves pidfile, writes recovery metadata, and blocks second start when meta write fails and host survives kill", async () => {
    const repoDir = tmp("r5-03-meta-fail-surviving");
    writeMinimalEnv(repoDir);
    const survivingPid = 51503;

    const res1 = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      stopTimeoutMs: 60,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => {
        // Obstruct data/quickstart.meta.json with a directory AFTER pre-spawn checks so wMeta fails!
        mkdirSync(join(repoDir, "data/quickstart.meta.json"), { recursive: true });
        return {
          pid: survivingPid,
          kill: () => {},
          waitExit: async () => false,
        };
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 07:01:00 2026" }),
      isPidAlive: (p) => p === survivingPid,
      verifyListenerPid: () => true,
      pollReady: async () => true,
    });

    expect(res1.exitCode).toBe(1);
    expect(existsSync(join(repoDir, "data/quickstart.lock"))).toBe(true);
    expect(existsSync(join(repoDir, "data/quickstart.pid"))).toBe(true);
    expect(existsSync(join(repoDir, "data/quickstart.recovery.json"))).toBe(true);

    let secondSpawns = 0;
    const res2 = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => {
        secondSpawns += 1;
        return { pid: 51504, kill: () => {}, waitExit: async () => true };
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 07:01:01 2026" }),
      isPidAlive: (p) => p === survivingPid,
      verifyListenerPid: () => true,
      pollReady: async () => true,
    });
    expect(res2.exitCode).toBe(1);
    expect(secondSpawns).toBe(0);
  });

  it("retains quickstart.lock and writes recovery record when os_start_time is unavailable and host fails to exit", async () => {
    const repoDir = tmp("r5-03-no-os-start-surviving");
    writeMinimalEnv(repoDir);
    const survivingPid = 51505;

    const res1 = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      stopTimeoutMs: 60,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => ({
        pid: survivingPid,
        kill: () => {},
        waitExit: async () => false,
      }),
      readProcessIdentity: () => null,
      isPidAlive: (p) => p === survivingPid,
      verifyListenerPid: () => true,
      pollReady: async () => true,
    });

    expect(res1.exitCode).toBe(1);
    expect(existsSync(join(repoDir, "data/quickstart.lock"))).toBe(true);
    expect(existsSync(join(repoDir, "data/quickstart.recovery.json"))).toBe(true);

    let secondSpawns = 0;
    const res2 = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => {
        secondSpawns += 1;
        return { pid: 51506, kill: () => {}, waitExit: async () => true };
      },
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "Sat Nov 28 07:02:00 2026" }),
      isPidAlive: (p) => p === survivingPid,
      verifyListenerPid: () => true,
      pollReady: async () => true,
    });
    expect(res2.exitCode).toBe(1);
    expect(secondSpawns).toBe(0);
  });
});
