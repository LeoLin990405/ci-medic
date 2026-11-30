// R6-01 (A1-1 / A2-1) Canon TDD reproduction tests:
// 1. Strip internal `CIMEDIC_SUPERVISOR_HOST_RECORD` from merged host env BEFORE C1 `loadConfig` / `createFlags` / `refuseHost`
//    AND before spawning the host process (exercising real C1 config validation and real `scripts/quickstart.mjs` wrapper).
// 2. Confine `recordSupervisorHostLaunch` strictly to `<canonicalWorkRoot>/supervisor-hosts.jsonl` where `canonicalWorkRoot`
//    is `dirname(realpathSync(resolve(repoDir)))`, matches `cimedic-onb-*`, is a non-symlink mode-0700 directory, and open
//    uses `O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW` (refusing external paths, wrong filenames, symlinks, and non-0700 dirs).
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { createFlags, loadConfig, refuseHost } from "../../../src/infra/index.js";
import { aScript, someTokens } from "../../helpers/builders.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const extraCleanup: string[] = [];

afterEach(() => {
  while (extraCleanup.length > 0) {
    const dir = extraCleanup.pop();
    if (dir) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // ignore
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
});

function makeValidC1Env(scriptDir: string): Record<string, string> {
  const scriptPath = join(scriptDir, "script.json");
  writeFileSync(scriptPath, JSON.stringify(aScript()));
  const tokens = someTokens("r6-01");
  return {
    PATH: "/usr/bin:/bin",
    HOME: "/tmp/home",
    DATABASE_URL: `postgres://app:${tokens.dbPassword}@127.0.0.1:1/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_SCRIPT_PATH: scriptPath,
    CIMEDIC_TOKEN_VIEWER: tokens.viewer,
    CIMEDIC_TOKEN_OPERATOR: tokens.operator,
    CIMEDIC_TOKEN_ADMIN: tokens.admin,
  };
}

async function realC1ValidateEnv(
  merged: Record<string, string | undefined>,
): Promise<{ ok: true; apiUrl: string } | { ok: false; error: string }> {
  const loaded = loadConfig(merged, null);
  if (!loaded.ok) return { ok: false, error: loaded.errors[0] ?? "config invalid" };
  try {
    await createFlags(loaded.config);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "flag policy error" };
  }
  const refusal = refuseHost(loaded.config, merged);
  if (refusal) return { ok: false, error: refusal };
  return { ok: true, apiUrl: loaded.config.api_url };
}

describe("R6-01 (A1-1 / A2-1): strip CIMEDIC_SUPERVISOR_HOST_RECORD before C1 loadConfig & confine supervisor journal", () => {
  it("strips CIMEDIC_SUPERVISOR_HOST_RECORD before real C1 loadConfig and host spawn while recording inside valid 0700 cimedic-onb workRoot", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
    extraCleanup.push(workRoot);
    chmodSync(workRoot, 0o700);
    const repoDir = join(workRoot, "repo");
    mkdirSync(repoDir, { recursive: true });
    const journalPath = join(workRoot, "supervisor-hosts.jsonl");
    const env = {
      ...makeValidC1Env(tmp("r6-01-script")),
      CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath,
    };

    let validateSawKey = true;
    let spawnSawKey = true;
    const res = await runQuickstart({
      repoDir,
      args: ["--detach"],
      env,
      validateEnv: async (merged) => {
        validateSawKey = "CIMEDIC_SUPERVISOR_HOST_RECORD" in merged;
        return realC1ValidateEnv(merged);
      },
      spawnHost: (childEnv) => {
        spawnSawKey = "CIMEDIC_SUPERVISOR_HOST_RECORD" in childEnv;
        return 51234;
      },
      pollReady: async () => true,
      readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "987654321" }),
      isPidAlive: (p) => p === 51234,
    });

    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stderr).not.toContain("unknown key CIMEDIC_SUPERVISOR_HOST_RECORD");
    expect(validateSawKey).toBe(false);
    expect(spawnSawKey).toBe(false);
    expect(existsSync(journalPath)).toBe(true);
    const rows = readFileSync(journalPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toEqual([
      expect.objectContaining({
        pid: 51234,
        os_start_time: "987654321",
        cwd: realpathSync(repoDir),
      }),
    ]);
  }, 20_000);

  it("real scripts/quickstart.mjs CLI wrapper does not fail with unknown key CIMEDIC_SUPERVISOR_HOST_RECORD", () => {
    const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
    extraCleanup.push(workRoot);
    chmodSync(workRoot, 0o700);
    const journalPath = join(workRoot, "supervisor-hosts.jsonl");

    // Deliberately omit DATABASE_URL so C1 loadConfig rejects cleanly without attempting to spawn a real host,
    // while proving CIMEDIC_SUPERVISOR_HOST_RECORD was stripped BEFORE C1 loadConfig ran!
    const valid = makeValidC1Env(tmp("r6-01-wrapper-script"));
    const envWithoutDb: Record<string, string> = {
      ...valid,
      CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath,
    };
    delete envWithoutDb["DATABASE_URL"];

    const proc = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/quickstart.mjs"), "--detach"], {
      cwd: REPO_ROOT,
      env: envWithoutDb,
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(proc.status).toBe(78);
    expect(proc.stderr).not.toContain("CIMEDIC_SUPERVISOR_HOST_RECORD");
  }, 20_000);

  it("refuses supervisor journal writes outside canonical 0700 cimedic-onb workRoot, wrong filename, non-0700 workRoot, or symlink target", async () => {
    const scriptDir = tmp("r6-01-confine-script");
    const baseEnv = makeValidC1Env(scriptDir);

    // Case A: External arbitrary path outside workRoot
    {
      const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
      extraCleanup.push(workRoot);
      chmodSync(workRoot, 0o700);
      const repoDir = join(workRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      const outsideFile = join(tmp("r6-01-outside"), "supervisor-hosts.jsonl");
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { ...baseEnv, CIMEDIC_SUPERVISOR_HOST_RECORD: outsideFile },
        validateEnv: realC1ValidateEnv,
        spawnHost: () => 52001,
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "111" }),
        isPidAlive: (p) => p === 52001,
      });
      expect(res.exitCode).toBe(1);
      expect(existsSync(outsideFile)).toBe(false);
    }

    // Case B: Wrong filename inside valid 0700 cimedic-onb workRoot
    {
      const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
      extraCleanup.push(workRoot);
      chmodSync(workRoot, 0o700);
      const repoDir = join(workRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      const wrongName = join(workRoot, "arbitrary.jsonl");
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { ...baseEnv, CIMEDIC_SUPERVISOR_HOST_RECORD: wrongName },
        validateEnv: realC1ValidateEnv,
        spawnHost: () => 52002,
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "222" }),
        isPidAlive: (p) => p === 52002,
      });
      expect(res.exitCode).toBe(1);
      expect(existsSync(wrongName)).toBe(false);
    }

    // Case C: Symlinked supervisor-hosts.jsonl inside valid workRoot pointing to external victim file
    {
      const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
      extraCleanup.push(workRoot);
      chmodSync(workRoot, 0o700);
      const repoDir = join(workRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      const victim = join(tmp("r6-01-victim"), "victim.txt");
      writeFileSync(victim, "ORIGINAL\n");
      const symJournal = join(workRoot, "supervisor-hosts.jsonl");
      symlinkSync(victim, symJournal);
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { ...baseEnv, CIMEDIC_SUPERVISOR_HOST_RECORD: symJournal },
        validateEnv: realC1ValidateEnv,
        spawnHost: () => 52003,
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "333" }),
        isPidAlive: (p) => p === 52003,
      });
      expect(res.exitCode).toBe(1);
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL\n");
    }

    // Case D: Non-0700 workRoot (0755) OR non-cimedic-onb-* parent directory
    {
      const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
      extraCleanup.push(workRoot);
      chmodSync(workRoot, 0o755);
      const repoDir = join(workRoot, "repo");
      mkdirSync(repoDir, { recursive: true });
      const journalPath = join(workRoot, "supervisor-hosts.jsonl");
      const res = await runQuickstart({
        repoDir,
        args: ["--detach"],
        env: { ...baseEnv, CIMEDIC_SUPERVISOR_HOST_RECORD: journalPath },
        validateEnv: realC1ValidateEnv,
        spawnHost: () => 52004,
        pollReady: async () => true,
        readProcessIdentity: () => ({ command: "node src/main.ts", os_start_time: "444" }),
        isPidAlive: (p) => p === 52004,
      });
      expect(res.exitCode).toBe(1);
      expect(existsSync(journalPath)).toBe(false);
    }
  }, 20_000);
});
