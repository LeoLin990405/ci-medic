// R14-04 (A1 #4 / A2 #2):
// 1. Share the authoritative OS lifecycle mutex at the verified repo-root boundary
//    (`<repoDir>/.quickstart.op.flock`) alongside `<repoDir>/.quickstart-recovery.json` so `quickstart`
//    start and `--stop` always serialize independently of `data/` health.
// 2. When `data/` is replaced by a symlink, regular file, unreadable directory (`chmod 000`), or contains
//    symlinked `data/quickstart.*` / corrupted lock files while a host is alive and root recovery is intact,
//    `quickstart --stop` MUST NOT exit early before reading root recovery: it MUST verify OS identity
//    (`os_start_time`, `cwd`, `instance_id`), stop the live host, preserve corrupted `data/` untouched,
//    unlink `.quickstart-recovery.json` once exit is confirmed, and return exitCode 1 reporting the corruption.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs("agentware-r14-04-");

function writeMinimalEnv(repoDir: string): void {
  writeFileSync(
    join(repoDir, ".env"),
    "CIMEDIC_LLM_PROVIDER=scripted\nDATABASE_URL=postgres://cimedic_app:AppPass123456789012345678@127.0.0.1:55433/cimedic\n",
  );
}

async function startTrackedDetachedHost(prefix: string, hostPid: number, osStart: string) {
  const repoDir = tmp(prefix);
  writeMinimalEnv(repoDir);
  mkdirSync(join(repoDir, "data"), { recursive: true });
  let alive = true;
  let instanceId = "";

  const startRes = await runQuickstart({
    repoDir,
    args: ["--detach"],
    env: {},
    stopTimeoutMs: 120,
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
        ? {
            command: "node src/main.ts",
            os_start_time: osStart,
            cwd: repoDir,
            instance_id: instanceId,
          }
        : null,
    isPidAlive: (p) => p === hostPid && alive,
    pollReady: async () => true,
  });
  expect(startRes.exitCode, startRes.stderr).toBe(0);
  expect(existsSync(join(repoDir, ".quickstart-recovery.json"))).toBe(true);

  return {
    repoDir,
    hostPid,
    osStart,
    getAlive: () => alive,
    setAlive: (v: boolean) => {
      alive = v;
    },
    getInstanceId: () => instanceId,
  };
}

describe("R14-04 (A1 #4 / A2 #2): repo-root quickstart lifecycle mutex and corrupt-data --stop resilience", () => {
  it("still verifies and stops a live host via root recovery when data/ is a symlink, regular file, unreadable directory, or has symlinked lock files (preserving corrupted data/ and exiting 1)", async () => {
    // Subcase A: `data/` replaced by a symlink pointing to an outside directory with victim file
    {
      const fx = await startTrackedDetachedHost("r14-04-symlink-data", 62401, "Sat Nov 28 18:10:01 2026");
      const outside = tmp("r14-04-outside-a");
      writeFileSync(join(outside, "victim.txt"), "keep-me\n");
      writeFileSync(join(outside, "quickstart.lock"), "victim-lock\n");
      rmSync(join(fx.repoDir, "data"), { recursive: true, force: true });
      symlinkSync(outside, join(fx.repoDir, "data"));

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

      expect(signals.length, "R19-01: must stop verified host despite symlinked data/").toBeGreaterThan(0);
      expect(fx.getAlive()).toBe(false);
      expect(stopRes.exitCode, "must still exit 1 reporting corrupted data/").toBe(1);
      expect(stopRes.stderr).toMatch(/symlink|data|flock|mutex/i);
      // Corrupted symlink and outside target MUST remain 100% untouched!
      expect(lstatSync(join(fx.repoDir, "data")).isSymbolicLink()).toBe(true);
      expect(readdirSync(outside).sort()).toEqual(["quickstart.lock", "victim.txt"]);
      expect(readFileSync(join(outside, "quickstart.lock"), "utf8")).toBe("victim-lock\n");
      expect(existsSync(join(fx.repoDir, ".quickstart-recovery.json"))).toBe(false);
    }

    // Subcase B: `data/` replaced by a regular file
    {
      const fx = await startTrackedDetachedHost("r14-04-file-data", 62402, "Sat Nov 28 18:10:02 2026");
      rmSync(join(fx.repoDir, "data"), { recursive: true, force: true });
      writeFileSync(join(fx.repoDir, "data"), "corrupt-regular-file\n");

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

      expect(signals.length, "R19-01: must stop verified host despite regular-file data/").toBeGreaterThan(0);
      expect(fx.getAlive()).toBe(false);
      expect(stopRes.exitCode).toBe(1);
      expect(readFileSync(join(fx.repoDir, "data"), "utf8")).toBe("corrupt-regular-file\n");
      expect(existsSync(join(fx.repoDir, ".quickstart-recovery.json"))).toBe(false);
    }

    // Subcase C: `data/` chmod 000 (unreadable directory)
    {
      const fx = await startTrackedDetachedHost("r14-04-unreadable-data", 62403, "Sat Nov 28 18:10:03 2026");
      const dataPath = join(fx.repoDir, "data");
      chmodSync(dataPath, 0o000);
      try {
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

        expect(signals.length, "R19-01: must stop verified host despite unreadable data/").toBeGreaterThan(0);
        expect(fx.getAlive()).toBe(false);
        expect(stopRes.exitCode).toBe(1);
        expect(existsSync(join(fx.repoDir, ".quickstart-recovery.json"))).toBe(false);
      } finally {
        chmodSync(dataPath, 0o700);
      }
    }

    // Subcase D: `data/quickstart.lock` AND `data/quickstart.op.flock` replaced by symlinks pointing outside
    {
      const fx = await startTrackedDetachedHost("r14-04-symlink-locks", 62404, "Sat Nov 28 18:10:04 2026");
      const outside = tmp("r14-04-outside-d");
      const victimFile = join(outside, "victim.dat");
      writeFileSync(victimFile, "do-not-touch\n");
      rmSync(join(fx.repoDir, "data", "quickstart.lock"), { force: true });
      rmSync(join(fx.repoDir, "data", "quickstart.op.flock"), { force: true });
      symlinkSync(victimFile, join(fx.repoDir, "data", "quickstart.lock"));
      symlinkSync(victimFile, join(fx.repoDir, "data", "quickstart.op.flock"));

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

      expect(signals.length, "R19-01: must stop verified host despite symlinked data locks").toBeGreaterThan(0);
      expect(fx.getAlive()).toBe(false);
      expect(stopRes.exitCode).toBe(1);
      expect(readFileSync(victimFile, "utf8")).toBe("do-not-touch\n");
      expect(lstatSync(join(fx.repoDir, "data", "quickstart.op.flock")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(fx.repoDir, ".quickstart-recovery.json"))).toBe(false);
    }
  });

  it("serializes start and --stop through the shared repo-root lifecycle mutex even when data/ is replaced during start, while keeping start fail-closed on symlinked data/", async () => {
    const repoDir = tmp("r14-04-root-mutex-serial");
    writeMinimalEnv(repoDir);
    mkdirSync(join(repoDir, "data"), { recursive: true });
    const hostPid = 62405;
    const osStart = "Sat Nov 28 18:11:00 2026";
    let alive = true;
    let stopWhileStartLockedResult: { exitCode: number; stderr: string } | null = null;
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
      pollReady: async () => {
        // While start holds the repo-root lifecycle mutex, corrupt data/ to a symlink and invoke --stop:
        // --stop MUST be serialized by the shared repo-root mutex (`already in progress`) instead of racing!
        const outside = tmp("r14-04-outside-race");
        rmSync(join(repoDir, "data"), { recursive: true, force: true });
        symlinkSync(outside, join(repoDir, "data"));
        stopWhileStartLockedResult = await runQuickstart({
          repoDir,
          args: ["--stop"],
          env: {},
          stopTimeoutMs: 150,
          validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
          readProcessIdentity: (p) =>
            p === hostPid && alive
              ? { command: "node src/main.ts", os_start_time: osStart, cwd: repoDir, instance_id: instanceId }
              : null,
          isPidAlive: (p) => p === hostPid && alive,
        });
        return true;
      },
    });

    expect(stopWhileStartLockedResult).not.toBeNull();
    expect(stopWhileStartLockedResult!.exitCode).toBe(1);
    expect(stopWhileStartLockedResult!.stderr).toMatch(/already in progress/i);
    // Start detects swapped data/ after pollReady, terminates spawned host, and exits 1!
    expect(startRes.exitCode).toBe(1);
    expect(alive).toBe(false);
    // And a fresh non---stop start against symlinked data/ STILL fails closed with 0 spawns!
    let spawns = 0;
    const secondStart = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => {
        spawns += 1;
        return 62406;
      },
    });
    expect(spawns).toBe(0);
    expect(secondStart.exitCode).toBe(1);
  });
});
