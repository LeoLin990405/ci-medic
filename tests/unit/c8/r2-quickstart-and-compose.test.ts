// R2-7 Canon TDD reproduction tests for A1-C2, A2-C8, and A2-C12:
// - Quickstart defaultVerifyPidIdentity binds OS process start time (lstart) + cmdline and rejects recycled PIDs.
// - Quickstart start and --stop share data/quickstart.lock, use fresh per-launch instance_id, and guard pidfile deletion by instance_id.
// - Quickstart defaultPollReady accepts C1/C7 OpenAPI `/readyz` (`{"ready":true}` with no illegal host_id) and rejects pre-existing ready host before spawn.
// - docker-compose.yml forwards all 6 C1 feature flags to host while keeping credential scoping intact.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import * as quickstartMod from "../../../src/control/adapters/cli/quickstart.js";
import { loadConfig } from "../../../src/infra/config.js";
import { createFlags } from "../../../src/infra/flags.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

describe("R2-7 (A1-C2 / A2-C8): quickstart OS start-time identity, shared start/stop lock, fresh instance_id, and OpenAPI /readyz", () => {
  it("defaultVerifyPidIdentity rejects a live process whose OS start time mismatches recorded os_start_time even when cmdline matches", () => {
    const verify = (quickstartMod as unknown as {
      defaultVerifyPidIdentity?: (
        pid: number,
        meta: quickstartMod.PidRecord & { os_start_time?: string },
        readIdentity?: (p: number) => { command: string; os_start_time: string } | null,
      ) => boolean;
    }).defaultVerifyPidIdentity;
    expect(typeof verify).toBe("function");

    const sameCmdDiffStart = verify!(
      process.pid,
      {
        pid: process.pid,
        host_id: "qs-1",
        started_at: "2026-11-28T00:00:00.000Z",
        os_start_time: "Fri Nov 27 10:00:00 2026",
      },
      () => ({
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: "Sat Nov 28 03:00:00 2026",
      }),
    );
    expect(sameCmdDiffStart).toBe(false);

    // Missing os_start_time in pid metadata must also fail closed when verifying a live process!
    const missingStartTime = verify!(
      process.pid,
      { pid: process.pid, host_id: "qs-1", started_at: "2026-11-28T00:00:00.000Z" },
      () => ({
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: "Sat Nov 28 03:00:00 2026",
      }),
    );
    expect(missingStartTime).toBe(false);

    // Exact cmdline + os_start_time match succeeds.
    const exactMatch = verify!(
      process.pid,
      {
        pid: process.pid,
        host_id: "qs-1",
        started_at: "2026-11-28T00:00:00.000Z",
        os_start_time: "Sat Nov 28 03:00:00 2026",
      },
      () => ({
        command: "node --experimental-strip-types src/main.ts",
        os_start_time: "Sat Nov 28 03:00:00 2026",
      }),
    );
    expect(exactMatch).toBe(true);
  });

  it("serializes --stop against active authoritative quickstart mutex and always mints a fresh per-launch instance_id even when CIMEDIC_HOST_ID is set", async () => {
    const dir = tmp("r2-qs-lock-stop");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data/quickstart.pid"), "55555\n");
    writeFileSync(
      join(dir, "data/quickstart.meta.json"),
      JSON.stringify({ pid: 55555, instance_id: "qs-old", host_id: "fixed-host", os_start_time: "Sat Nov 28 01:00:00 2026" }),
    );
    // Simulate active start holding the authoritative repo-root lifecycle mutex (`.quickstart.op.flock`, R14-04 / R16-03)
    const flockPath = join(dir, ".quickstart.op.flock");
    const flockHolder = new DatabaseSync(flockPath);
    chmodSync(flockPath, 0o600);
    flockHolder.exec("PRAGMA busy_timeout = 0;");
    flockHolder.exec("CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY);");
    flockHolder.exec("BEGIN EXCLUSIVE;");

    let killCalls = 0;
    let stopWhileLocked: Awaited<ReturnType<typeof quickstartMod.runQuickstart>>;
    try {
      stopWhileLocked = await quickstartMod.runQuickstart({
        repoDir: dir,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        killPid: () => {
          killCalls += 1;
        },
        isPidAlive: () => true,
        verifyPidIdentity: () => true,
        stopTimeoutMs: 50,
      });
    } finally {
      try {
        flockHolder.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      flockHolder.close();
    }
    expect(stopWhileLocked.exitCode).not.toBe(0);
    expect(killCalls).toBe(0);
    expect(existsSync(join(dir, "data/quickstart.pid"))).toBe(true);

    // Fresh per-launch instance_id even when caller sets CIMEDIC_HOST_ID="static-host"
    const dir2 = tmp("r2-qs-fresh-instance");
    const seenInstanceIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      let alive = true;
      const startRes = await quickstartMod.runQuickstart({
        repoDir: dir2,
        args: ["--detach"],
        env: { CIMEDIC_HOST_ID: "static-host" },
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        spawnHost: () => 60000 + i,
        readProcessIdentity: (p) => ({ command: "node --experimental-strip-types src/main.ts", os_start_time: `ticks:${String(p)}` }),
        isPidAlive: (p) => p === 60000 + i && alive,
        verifyPidIdentity: () => true,
        killPid: () => {
          alive = false;
        },
        pollReady: async (_url, _timeout, expectedInstanceId) => {
          if (expectedInstanceId) seenInstanceIds.push(expectedInstanceId);
          return true;
        },
      });
      expect(startRes.exitCode).toBe(0);
      const meta = JSON.parse(readFileSync(join(dir2, "data/quickstart.meta.json"), "utf8")) as Record<string, unknown>;
      expect(typeof meta["instance_id"]).toBe("string");
      expect(meta["instance_id"]).not.toBe("static-host");

      const stopRes = await quickstartMod.runQuickstart({
        repoDir: dir2,
        args: ["--stop"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
        isPidAlive: (p) => p === 60000 + i && alive,
        verifyPidIdentity: () => true,
        killPid: () => {
          alive = false;
        },
      });
      expect(stopRes.exitCode).toBe(0);
    }
    expect(seenInstanceIds.length).toBe(2);
    expect(seenInstanceIds[0]).not.toBe(seenInstanceIds[1]);
    expect(seenInstanceIds[0]).not.toBe("static-host");
  });

  it("default /readyz polling accepts OpenAPI compliant {ready:true} without host_id and fails if /readyz is already 200 before spawn", async () => {
    const origFetch = globalThis.fetch;
    try {
      // 1. Pre-existing ready host before spawn -> MUST fail closed with 0 spawns!
      let fetchStep = 0;
      globalThis.fetch = (async () => {
        fetchStep += 1;
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ready: true }),
          json: async () => ({ ready: true }),
        };
      }) as typeof globalThis.fetch;

      const dirPre = tmp("r2-qs-already-ready");
      let spawnCount = 0;
      const preRes = await quickstartMod.runQuickstart({
        repoDir: dirPre,
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18787" }),
        spawnHost: () => {
          spawnCount += 1;
          return 70001;
        },
        isPidAlive: () => true,
        killPid: () => undefined,
        stopTimeoutMs: 50,
        readyTimeoutMs: 200,
      });
      expect(preRes.exitCode).not.toBe(0);
      expect(spawnCount).toBe(0);
      expect(fetchStep).toBeGreaterThanOrEqual(1);

      // 2. Fresh start: first probe (pre-spawn) refuses/fails, then after spawn /readyz returns OpenAPI 200 {"ready":true} -> PASSES!
      let afterSpawn = false;
      globalThis.fetch = (async () => {
        if (!afterSpawn) {
          throw new Error("ECONNREFUSED");
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ready: true }),
          json: async () => ({ ready: true }),
        };
      }) as typeof globalThis.fetch;

      const dirOk = tmp("r2-qs-openapi-readyz");
      const okRes = await quickstartMod.runQuickstart({
        repoDir: dirOk,
        args: ["--detach"],
        env: {},
        validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:18788" }),
        spawnHost: () => {
          afterSpawn = true;
          return 70002;
        },
        readProcessIdentity: () => ({ command: "node --experimental-strip-types src/main.ts", os_start_time: "ticks:70002" }),
        isPidAlive: (p) => p === 70002,
        verifyListenerPid: (_url, p) => p === 70002,
        killPid: () => undefined,
        stopTimeoutMs: 50,
        readyTimeoutMs: 200,
      });
      expect(okRes.exitCode).toBe(0);
      expect(okRes.stdout).toContain("next: npm run cli -- goal submit --fixture shop --scenario off-by-one --wait");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("R2-7 (A2-C12): docker-compose.yml forwards all 6 C1 feature flags so sandbox.container / worker.real fail with exit 78", () => {
  it("forwards all 6 C1 flags in host.environment without env_file or owner secrets and triggers c6b refusal through Compose env resolution", async () => {
    const raw = readFileSync(join(REPO_ROOT, "docker-compose.yml"), "utf8");
    expect(raw).not.toMatch(/^\s*env_file\s*:/m);
    const parsed = parseYaml(raw) as {
      services: {
        host: {
          environment: Record<string, string>;
        };
      };
    };
    const hostEnv = parsed.services.host.environment;
    const expectedFlags = [
      "CIMEDIC_FLAG_WORKER_REAL",
      "CIMEDIC_FLAG_SANDBOX_CONTAINER",
      "CIMEDIC_FLAG_REVIEW_LLM",
      "CIMEDIC_FLAG_TRIGGER_GITHUB",
      "CIMEDIC_FLAG_WORKFLOW_LARGE",
      "CIMEDIC_FLAG_TELEMETRY_OTLP",
    ];
    for (const flagKey of expectedFlags) {
      expect(hostEnv[flagKey], `host.environment must forward ${flagKey}`).toBeDefined();
      expect(hostEnv[flagKey]).toContain(flagKey);
    }
    // Credential scoping remains intact
    expect(hostEnv["MIGRATION_DATABASE_URL"]).toBeUndefined();
    expect(hostEnv["PG_OWNER_PASSWORD"]).toBeUndefined();
    expect(hostEnv["PG_APP_PASSWORD"]).toBeUndefined();

    // Simulate Compose resolving host.environment with caller setting CIMEDIC_FLAG_SANDBOX_CONTAINER=true
    const resolveComposeEnv = (caller: Record<string, string>): Record<string, string> => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(hostEnv)) {
        out[k] = String(v).replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_m, varName: string, defVal?: string) => {
          const val = caller[varName];
          return val !== undefined && val !== "" ? val : (defVal ?? "");
        });
      }
      return out;
    };

    const baseCaller = {
      PG_APP_PASSWORD: "app-secret-value-1234",
      CIMEDIC_TOKEN_VIEWER: "v".repeat(48),
      CIMEDIC_TOKEN_OPERATOR: "o".repeat(48),
      CIMEDIC_TOKEN_ADMIN: "a".repeat(48),
      ANTHROPIC_API_KEY: "sk-ant-test-1234567890",
    };

    // Case 1: sandbox.container=true -> C1 createFlags refuses with exit 78 & requires c6b
    const env1 = resolveComposeEnv({ ...baseCaller, CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" });
    const cfg1 = loadConfig(env1);
    expect(cfg1.ok).toBe(true);
    if (cfg1.ok) {
      await expect(createFlags(cfg1.config, env1)).rejects.toThrow(/requires c6b/i);
    }

    // Case 2: worker.real=true + sandbox.container=true -> C1 createFlags refuses with exit 78 & requires c6b
    const env2 = resolveComposeEnv({
      ...baseCaller,
      CIMEDIC_FLAG_SANDBOX_CONTAINER: "true",
      CIMEDIC_FLAG_WORKER_REAL: "true",
    });
    const cfg2 = loadConfig(env2);
    expect(cfg2.ok).toBe(true);
    if (cfg2.ok) {
      await expect(createFlags(cfg2.config, env2)).rejects.toThrow(/requires c6b/i);
    }
  });
});
