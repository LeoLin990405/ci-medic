// D5 Canon TDD unit tests for C8-CMP-01a, C8-CMP-04a, C8-IMG-01a, C8-QS-01b, and C8-QS-02a.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { createFlags, loadConfig, refuseHost } from "../../../src/infra/index.js";
import { aHostEnv, aScript } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const SETUP_MOD = "src/control/adapters/cli/setup.ts";
const QUICKSTART_MOD = "src/control/adapters/cli/quickstart.ts";

const PINNED_REF = /^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/;

interface SetupResult {
  ok: boolean;
  message: string;
  envPath: string;
}

interface QuickstartResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

describe("D5 C8-CMP-01a & C8-IMG-01a static compose, init script, and Dockerfile checks", () => {
  it("ships docker-compose.yml with exact 4 services, digest pins, 127.0.0.1 ports, no docker.sock, and ordered depends_on", () => {
    const composePath = join(REPO_ROOT, "docker-compose.yml");
    expect(existsSync(composePath)).toBe(true);
    const raw = readFileSync(composePath, "utf8");
    expect(raw).not.toContain(":latest");
    expect(raw).not.toContain("/var/run/docker.sock");

    const doc = parseYaml(raw) as {
      services?: Record<
        string,
        {
          image?: string;
          profiles?: string[];
          ports?: string[];
          volumes?: string[];
          depends_on?: Record<string, { condition?: string }>;
          read_only?: boolean;
          user?: string;
        }
      >;
    };
    const services = doc.services ?? {};
    expect(Object.keys(services).sort()).toEqual(["host", "migrate", "postgres", "postgres-test"]);

    expect(services["postgres-test"]?.profiles).toEqual(["test"]);
    expect(services["postgres"]?.profiles).toBeUndefined();
    expect(services["migrate"]?.profiles).toBeUndefined();
    expect(services["host"]?.profiles).toBeUndefined();

    for (const [name, svc] of Object.entries(services)) {
      if (svc.image !== undefined) {
        expect(svc.image, `service ${name} image`).toMatch(PINNED_REF);
      }
      for (const port of svc.ports ?? []) {
        expect(String(port), `service ${name} port`).toMatch(/^127\.0\.0\.1:/);
      }
      for (const vol of svc.volumes ?? []) {
        expect(String(vol), `service ${name} volume`).not.toContain("docker.sock");
      }
    }

    expect(services["migrate"]?.depends_on?.["postgres"]?.condition).toBe("service_healthy");
    expect(services["host"]?.depends_on?.["migrate"]?.condition).toBe("service_completed_successfully");
    expect(services["host"]?.read_only).toBe(true);
    expect(String(services["host"]?.user)).toBe("10001");

    // Postgres init script exists and uses psql -v
    const initScript = join(REPO_ROOT, "deploy/postgres/init/01-roles.sh");
    expect(existsSync(initScript)).toBe(true);
    const initText = readFileSync(initScript, "utf8");
    expect(initText).toContain("psql");
    expect(initText).toContain("-v");
    expect(initText).toContain("cimedic_owner");
    expect(initText).toContain("cimedic_app");
  });

  it("ships Dockerfile pinned by digest, npm ci --omit=dev --ignore-scripts only, USER 10001, and 0700 /app/data/blobs", () => {
    const dockerfilePath = join(REPO_ROOT, "Dockerfile");
    expect(existsSync(dockerfilePath)).toBe(true);
    const lines = readFileSync(dockerfilePath, "utf8").split("\n");
    const fromLines = lines.filter((l) => /^\s*FROM\s+/i.test(l));
    expect(fromLines.length).toBeGreaterThanOrEqual(1);
    for (const line of fromLines) {
      const ref = line.trim().split(/\s+/)[1] ?? "";
      expect(ref).toMatch(PINNED_REF);
      expect(ref).not.toContain(":latest");
    }
    const text = lines.join("\n");
    expect(text).toContain("npm ci --omit=dev --ignore-scripts");
    expect(text).not.toContain("npm install");
    expect(text).toMatch(/^USER\s+10001\b/m);
    expect(text).toContain("/app/data/blobs");
    expect(text).toContain("10001");
    expect(text).toContain("0700");
  });
});

describe("D5 C8-CMP-04a container flags fail host start-up with exit 78 and requires c6b", () => {
  it("refuses host startup when sandbox.container or worker.real+sandbox.container is enabled", () => {
    const dir = tmp("d5-cmp04");
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify(aScript()));

    for (const extra of [
      { CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" },
      { CIMEDIC_FLAG_WORKER_REAL: "true", CIMEDIC_FLAG_SANDBOX_CONTAINER: "true" },
    ]) {
      const res = spawnSync(process.execPath, ["src/main.ts"], {
        cwd: REPO_ROOT,
        env: aHostEnv(scriptPath, undefined, extra),
        encoding: "utf8",
      });
      expect(res.status).toBe(78);
      expect(res.stderr).toContain("requires c6b");
    }
  });
});

describe("D5 C8-QS-02a setup helper generates secrets without printing or overwriting", () => {
  it("fresh: creates .env mode 0600, generates distinct 48-char tokens & 32-char PG passwords, builds URLs, idempotent, loadConfig parses it", async () => {
    const runSetup = await importOrFail<(opts: { repoDir: string; examplePath?: string; envPath?: string }) => SetupResult>(
      SETUP_MOD,
      "runSetup",
    );
    const parseEnvFile = await importOrFail<(text: string) => Record<string, string>>(SETUP_MOD, "parseEnvFile");

    const dir = tmp("d5-setup-fresh");
    const examplePath = join(dir, ".env.example");
    writeFileSync(
      examplePath,
      [
        "CIMEDIC_LLM_PROVIDER=anthropic",
        "CIMEDIC_LLM_MODEL=claude-sonnet-4-6",
        "ANTHROPIC_API_KEY=",
        "PG_OWNER_PASSWORD=",
        "PG_APP_PASSWORD=",
        "DATABASE_URL=",
        "MIGRATION_DATABASE_URL=",
        "CIMEDIC_TOKEN_VIEWER=",
        "CIMEDIC_TOKEN_OPERATOR=",
        "CIMEDIC_TOKEN_ADMIN=",
      ].join("\n") + "\n",
    );

    const first = runSetup({ repoDir: dir, examplePath });
    expect(first.ok).toBe(true);
    const envPath = join(dir, ".env");
    expect(existsSync(envPath)).toBe(true);
    expect(statSync(envPath).mode & 0o777).toBe(0o600);

    const raw1 = readFileSync(envPath, "utf8");
    const vals1 = parseEnvFile(raw1);

    const tokens = [vals1["CIMEDIC_TOKEN_VIEWER"], vals1["CIMEDIC_TOKEN_OPERATOR"], vals1["CIMEDIC_TOKEN_ADMIN"]];
    for (const tok of tokens) {
      expect(tok).toMatch(/^[A-Za-z0-9]{48}$/);
      expect(first.message).not.toContain(tok!);
    }
    expect(new Set(tokens).size).toBe(3);

    expect(vals1["PG_OWNER_PASSWORD"]).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(vals1["PG_APP_PASSWORD"]).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(first.message).not.toContain(vals1["PG_OWNER_PASSWORD"]!);
    expect(first.message).not.toContain(vals1["PG_APP_PASSWORD"]!);

    expect(vals1["DATABASE_URL"]).toBe(
      `postgres://cimedic_app:${vals1["PG_APP_PASSWORD"]}@127.0.0.1:55433/cimedic`,
    );
    expect(vals1["MIGRATION_DATABASE_URL"]).toBe(
      `postgres://cimedic_owner:${vals1["PG_OWNER_PASSWORD"]}@127.0.0.1:55433/cimedic`,
    );

    // Second run is idempotent and prints no secrets
    const second = runSetup({ repoDir: dir, examplePath });
    expect(second.ok).toBe(true);
    expect(readFileSync(envPath, "utf8")).toBe(raw1);
    for (const tok of tokens) expect(second.message).not.toContain(tok!);

    // loadConfig parses generated .env when provider is switched to scripted
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify(aScript()));
    const loaded = loadConfig({ ...vals1, CIMEDIC_LLM_PROVIDER: "scripted", CIMEDIC_SCRIPT_PATH: scriptPath }, null);
    expect(loaded.ok).toBe(true);
  });

  it("partial: preserves pre-existing CIMEDIC_TOKEN_ADMIN and custom DATABASE_URL while filling empty values", async () => {
    const runSetup = await importOrFail<(opts: { repoDir: string; examplePath?: string; envPath?: string }) => SetupResult>(
      SETUP_MOD,
      "runSetup",
    );
    const parseEnvFile = await importOrFail<(text: string) => Record<string, string>>(SETUP_MOD, "parseEnvFile");

    const dir = tmp("d5-setup-partial");
    const envPath = join(dir, ".env");
    const fixedAdmin = "FixedAdminTokenValue1234567890123456789012345678";
    const fixedDb = "postgres://custom:pass@127.0.0.1:55999/custom";
    writeFileSync(
      envPath,
      [
        "CIMEDIC_LLM_PROVIDER=anthropic",
        "PG_OWNER_PASSWORD=",
        "PG_APP_PASSWORD=",
        `DATABASE_URL=${fixedDb}`,
        "MIGRATION_DATABASE_URL=",
        "CIMEDIC_TOKEN_VIEWER=",
        "CIMEDIC_TOKEN_OPERATOR=",
        `CIMEDIC_TOKEN_ADMIN=${fixedAdmin}`,
      ].join("\n") + "\n",
    );

    const res = runSetup({ repoDir: dir, envPath });
    expect(res.ok).toBe(true);
    const vals = parseEnvFile(readFileSync(envPath, "utf8"));
    expect(vals["CIMEDIC_TOKEN_ADMIN"]).toBe(fixedAdmin);
    expect(vals["DATABASE_URL"]).toBe(fixedDb);
    expect(vals["CIMEDIC_TOKEN_VIEWER"]).toMatch(/^[A-Za-z0-9]{48}$/);
    expect(vals["CIMEDIC_TOKEN_OPERATOR"]).toMatch(/^[A-Za-z0-9]{48}$/);
    expect(vals["MIGRATION_DATABASE_URL"]).toContain("cimedic_owner:");
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
  });
});

describe("D5 C8-QS-01b quickstart fails fast with exit 78 when default anthropic key is missing", () => {
  it("exits 78 with ANTHROPIC_API_KEY and .env.example hint, leaks no secret, spawns nothing, and supports --detach/--stop lifecycle", async () => {
    const runSetup = await importOrFail<(opts: { repoDir: string; examplePath?: string }) => SetupResult>(
      SETUP_MOD,
      "runSetup",
    );
    const parseEnvFile = await importOrFail<(text: string) => Record<string, string>>(SETUP_MOD, "parseEnvFile");
    const runQuickstart = await importOrFail<
      (opts: {
        repoDir: string;
        args: string[];
        env: Record<string, string | undefined>;
        validateEnv: (merged: Record<string, string | undefined>) => Promise<{ ok: true; apiUrl: string } | { ok: false; error: string }>;
        spawnHost?: (merged: Record<string, string | undefined>) => number;
        readProcessIdentity?: (pid: number) => { command: string; os_start_time: string } | null;
        pollReady?: (apiUrl: string, timeoutMs: number) => Promise<boolean>;
        killPid?: (pid: number) => void;
      }) => Promise<QuickstartResult>
    >(QUICKSTART_MOD, "runQuickstart");

    const dir = tmp("d5-qs");
    const examplePath = join(dir, ".env.example");
    writeFileSync(
      examplePath,
      [
        "CIMEDIC_LLM_PROVIDER=anthropic",
        "CIMEDIC_LLM_MODEL=claude-sonnet-4-6",
        "ANTHROPIC_API_KEY=",
        "PG_OWNER_PASSWORD=",
        "PG_APP_PASSWORD=",
        "DATABASE_URL=",
        "MIGRATION_DATABASE_URL=",
        "CIMEDIC_TOKEN_VIEWER=",
        "CIMEDIC_TOKEN_OPERATOR=",
        "CIMEDIC_TOKEN_ADMIN=",
      ].join("\n") + "\n",
    );
    runSetup({ repoDir: dir, examplePath });
    const envVals = parseEnvFile(readFileSync(join(dir, ".env"), "utf8"));

    const realValidate = async (merged: Record<string, string | undefined>) => {
      const loaded = loadConfig(merged, null);
      if (!loaded.ok) return { ok: false as const, error: loaded.errors[0] ?? "config invalid" };
      try {
        await createFlags(loaded.config);
      } catch (err) {
        return { ok: false as const, error: err instanceof Error ? err.message : "flag error" };
      }
      const refused = refuseHost(loaded.config, merged);
      if (refused) return { ok: false as const, error: refused };
      return { ok: true as const, apiUrl: loaded.config.api_url };
    };

    let spawned = 0;
    const failRes = await runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: {},
      validateEnv: realValidate,
      spawnHost: () => {
        spawned += 1;
        return 99999;
      },
      pollReady: async () => true,
    });
    expect(failRes.exitCode).toBe(78);
    expect(spawned).toBe(0);
    expect(failRes.stderr).toContain("ANTHROPIC_API_KEY");
    expect(failRes.stderr).toContain(".env.example");
    expect(failRes.stderr).not.toContain(envVals["CIMEDIC_TOKEN_ADMIN"]!);
    expect(failRes.stderr).not.toContain(envVals["PG_APP_PASSWORD"]!);
    expect(existsSync(join(dir, "data/quickstart.pid"))).toBe(false);

    // Detach + stop with valid scripted env
    const scriptPath = join(dir, "script.json");
    writeFileSync(scriptPath, JSON.stringify(aScript()));
    mkdirSync(join(dir, "data"), { recursive: true });
    let killedPid = 0;
    const okDetach = await runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: { CIMEDIC_LLM_PROVIDER: "scripted", CIMEDIC_SCRIPT_PATH: scriptPath },
      validateEnv: realValidate,
      spawnHost: () => 54321,
      readProcessIdentity: () => ({ command: "node --experimental-strip-types src/main.ts", os_start_time: "ticks:54321" }),
      pollReady: async () => true,
    });
    expect(okDetach.exitCode).toBe(0);
    expect(okDetach.stdout).toContain("next: npm run cli -- goal submit --fixture shop --scenario off-by-one --wait");
    expect(readFileSync(join(dir, "data/quickstart.pid"), "utf8").trim()).toBe("54321");

    let hostAlive = true;
    const okStop = await runQuickstart({
      repoDir: dir,
      args: ["--stop"],
      env: {},
      validateEnv: realValidate,
      isPidAlive: (pid) => pid === 54321 && hostAlive,
      verifyPidIdentity: (pid) => pid === 54321,
      killPid: (pid) => {
        killedPid = pid;
        hostAlive = false;
      },
    });
    expect(okStop.exitCode).toBe(0);
    expect(killedPid).toBe(54321);
    expect(existsSync(join(dir, "data/quickstart.pid"))).toBe(false);
  });
});
