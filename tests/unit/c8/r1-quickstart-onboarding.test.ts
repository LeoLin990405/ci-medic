// R1 Canon TDD reproduction tests for A1-C1/A2-C7 (quickstart lifecycle) and A1-C2/A2-C7/A2-C8 (onboarding hardening).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck, validateOnboardingReadme } from "../../../src/control/adapters/cli/onboarding-check.js";
import { runQuickstart } from "../../../src/control/adapters/cli/quickstart.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

describe("R1-C1 (A1-C1 / A2-C7): quickstart single-instance lock, readyz binding, and verified stop", () => {
  it("refuses to delete pidfile and exits non-zero when --stop process stays alive or PID identity mismatches", async () => {
    const dir = tmp("r1-qs-stop");
    mkdirSync(join(dir, "data"), { recursive: true });
    const pidFile = join(dir, "data/quickstart.pid");
    writeFileSync(pidFile, JSON.stringify({ pid: 77777, host_id: "qs-instance-1", started_at: "2026-11-28T00:00:00.000Z" }));

    // Case 1: process never exits -> --stop MUST fail and preserve pidfile
    const stillAliveRes = await runQuickstart({
      repoDir: dir,
      args: ["--stop"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      killPid: () => undefined,
      isPidAlive: () => true,
      verifyPidIdentity: () => true,
      stopTimeoutMs: 50,
    } as Parameters<typeof runQuickstart>[0]);
    expect(stillAliveRes.exitCode).not.toBe(0);
    expect(existsSync(pidFile)).toBe(true);

    // Case 2: PID reused by another process -> --stop MUST NOT signal it and MUST fail
    let killCalls = 0;
    const reusedRes = await runQuickstart({
      repoDir: dir,
      args: ["--stop"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      killPid: () => {
        killCalls += 1;
      },
      isPidAlive: () => true,
      verifyPidIdentity: () => false,
      stopTimeoutMs: 50,
    } as Parameters<typeof runQuickstart>[0]);
    expect(reusedRes.exitCode).not.toBe(0);
    expect(killCalls).toBe(0);
    expect(existsSync(pidFile)).toBe(true);
  });

  it("rejects concurrent --detach when existing quickstart host is alive and rejects /readyz from a different instance", async () => {
    const dir = tmp("r1-qs-concurrent");
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(
      join(dir, "data/quickstart.pid"),
      JSON.stringify({ pid: 55555, host_id: "qs-existing", started_at: "2026-11-28T00:00:00.000Z" }),
    );

    let spawned = 0;
    const dupRes = await runQuickstart({
      repoDir: dir,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      isPidAlive: (p: number) => p === 55555,
      verifyPidIdentity: () => true,
      spawnHost: () => {
        spawned += 1;
        return 66666;
      },
      pollReady: async () => true,
    } as Parameters<typeof runQuickstart>[0]);
    expect(dupRes.exitCode).not.toBe(0);
    expect(spawned).toBe(0);

    // Different dir: stale /readyz returning another host_id must NOT pass readiness!
    const dir2 = tmp("r1-qs-stale-readyz");
    let killed = 0;
    let alive = true;
    const staleRes = await runQuickstart({
      repoDir: dir2,
      args: ["--detach"],
      env: {},
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
      spawnHost: () => 66667,
      isPidAlive: () => alive,
      verifyPidIdentity: () => true,
      killPid: () => {
        killed += 1;
        alive = false;
      },
      stopTimeoutMs: 100,
      pollReady: async (_apiUrl: string, _timeoutMs: number, expectedHostId?: string) => {
        // Simulates receiving a 200 from a stale instance whose host_id != expectedHostId
        expect(expectedHostId).toMatch(/^qs-/);
        return false;
      },
    } as Parameters<typeof runQuickstart>[0]);
    expect(staleRes.exitCode).not.toBe(0);
    expect(killed).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(dir2, "data/quickstart.pid"))).toBe(false);
  });
});

describe("R1-C2 (A1-C2 / A2-C7 / A2-C8): onboarding static parser, key-env whitelist, unified budget, and cleanup verification", () => {
  it("rejects quoted absolute paths, redirected absolute paths, .. traversal, and commented-out required steps", () => {
    const quotedAbs = [
      "## Quickstart",
      "```bash onboarding",
      'cat "/etc/passwd"',
      "npm run setup",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(quotedAbs)).toMatchObject({ ok: false, error: expect.stringContaining("path outside clone") });

    const redirAbs = [
      "## Quickstart",
      "```bash onboarding",
      "echo hi >/tmp/pwned",
      "npm run setup",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(redirAbs)).toMatchObject({ ok: false, error: expect.stringContaining("path outside clone") });

    const dotDot = [
      "## Quickstart",
      "```bash onboarding",
      "cat ../secret.txt",
      "npm run setup",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(dotDot)).toMatchObject({ ok: false, error: expect.stringContaining("path outside clone") });

    const commentedOnly = [
      "## Quickstart",
      "```bash onboarding",
      "# npm run setup",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(commentedOnly).ok).toBe(false);
  });

  it("rejects non-provider --key-env names before cloning and enforces unified deadline + verified cleanup (preserving clone on cleanup failure)", async () => {
    const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");

    // Arbitrary --key-env like BASH_ENV must be refused BEFORE cloning
    let cloned = 0;
    const badKeyRes = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: false,
      keyEnvName: "BASH_ENV",
      keyEnvValue: "/tmp/evil.sh",
      cloneRepo: () => {
        cloned += 1;
      },
    });
    expect(badKeyRes.exitCode).not.toBe(0);
    expect(cloned).toBe(0);
    expect(badKeyRes.stderr).toMatch(/key-env|allowed/i);

    // Clone exceeding unified deadline aborts before running script
    let now = 1_000_000;
    let scriptRan = 0;
    const slowCloneRes = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      limitS: 5,
      nowMs: () => now,
      cloneRepo: (_src, dest) => {
        mkdirSync(dest, { recursive: true });
        now += 6_000;
      },
      execScript: async () => {
        scriptRan += 1;
        return { exitCode: 0, timedOut: false, sigint: false, stdout: "", stderr: "" };
      },
      cleanupCompose: () => ({ status: 0, stderr: "" }) as unknown as void,
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(slowCloneRes.exitCode).toBe(1);
    expect(slowCloneRes.stderr).toContain("ONBOARDING FAIL timeout");
    expect(scriptRan).toBe(0);

    // Compose teardown failure MUST fail runOnboardingCheck and preserve temp clone for recovery!
    let createdClone = "";
    const badCleanupRes = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      limitS: 60,
      cloneRepo: (_src, dest) => {
        createdClone = dest;
        mkdirSync(dest, { recursive: true });
      },
      execScript: async () => ({ exitCode: 0, timedOut: false, sigint: false, stdout: "ok", stderr: "" }),
      cleanupCompose: () => ({ status: 1, stderr: "docker compose down failed" }) as unknown as void,
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(badCleanupRes.exitCode).not.toBe(0);
    expect(badCleanupRes.stderr).toMatch(/cleanup failed|compose/i);
    expect(existsSync(createdClone)).toBe(true);
  });
});
