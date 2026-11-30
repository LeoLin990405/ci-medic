// R2-8 Canon TDD reproduction tests for A1-C1, A1-C3, and A2-C9:
// - Strict restricted onboarding command grammar (rejects extra shell commands, pipes, semicolons, subshells, echo-faked steps).
// - C1 redaction of API keys / secret values in failed onboarding stderr.
// - Trusted in-process quickstart stop with minimalEnv (never executing cloned scripts/quickstart.mjs with inherited env).
// - Corrupted/symlinked quickstart.pid and unexited script process group (`groupExited: false`) fail cleanup and preserve clone.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runOnboardingCheck, validateOnboardingReadme } from "../../../src/control/adapters/cli/onboarding-check.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

describe("R2-8 (A1-C1 / A2-C9): strict onboarding command grammar and C1 stderr redaction", () => {
  it("rejects extra shell commands, command chaining with ; or |, subshells, and echo-faked required steps while accepting valid README", () => {
    const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    expect(validateOnboardingReadme(realReadme).ok).toBe(true);

    // Valid README with `npm ci && npm run setup` also allowed
    const chainedValid = [
      "## Quickstart",
      "```bash onboarding",
      "npm ci && npm run setup",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(chainedValid).ok).toBe(true);

    // 1. Extra arbitrary command (`env` / `curl`)
    const extraCmd = [
      "## Quickstart",
      "```bash onboarding",
      "env",
      "npm run setup",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(extraCmd).ok).toBe(false);

    // 2. Semicolon injection (`npm run setup; id`)
    const semicolonInject = [
      "## Quickstart",
      "```bash onboarding",
      "npm run setup; id",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(semicolonInject).ok).toBe(false);

    // 3. Pipe / subshell (`$(id)`)
    const subshellInject = [
      "## Quickstart",
      "```bash onboarding",
      "npm run setup $(id)",
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(subshellInject).ok).toBe(false);

    // 4. Echo faking required command text
    const echoFake = [
      "## Quickstart",
      "```bash onboarding",
      'echo "npm run setup"',
      "docker compose up -d postgres migrate",
      "npm run quickstart -- --detach",
      "npm run cli -- demo --scenario off-by-one",
      "```",
    ].join("\n");
    expect(validateOnboardingReadme(echoFake).ok).toBe(false);
  });

  it("redacts injected provider API key and secret patterns from failed onboarding script stderr", async () => {
    const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const secretKey = "sk-ant-api03-SUPERSECRETKEYVALUE9876543210";

    const res = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: false,
      keyEnvName: "ANTHROPIC_API_KEY",
      keyEnvValue: secretKey,
      cloneRepo: (_src, dest) => {
        mkdirSync(dest, { recursive: true });
      },
      execScript: async () => ({
        exitCode: 1,
        timedOut: false,
        sigint: false,
        stdout: "",
        stderr: `auth failed using key ${secretKey} with Bearer tok_secret_value_1234567890`,
      }),
      cleanupCompose: () => ({ status: 0, stderr: "" }),
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });

    expect(res.exitCode).toBe(1);
    expect(res.stderr).not.toContain(secretKey);
    expect(res.stderr).not.toContain("tok_secret_value_1234567890");
    expect(res.stderr).toMatch(/\[REDACTED(?::[^\]]+)?\]/i);
  });
});

describe("R2-8 (A1-C3 / A2-C9): trusted minimal-env cleanup, corrupted pidfile failure, and process-group exit confirmation", () => {
  it("fails cleanup and preserves clone when quickstart.pid is corrupted or when script process group fails to exit", async () => {
    const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");

    // 1. Corrupted/unparseable quickstart.pid must NOT silently pass and delete clone!
    let corruptedClone = "";
    const badPidRes = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      cloneRepo: (_src, dest) => {
        corruptedClone = dest;
        mkdirSync(join(dest, "data"), { recursive: true });
        writeFileSync(join(dest, "data/quickstart.pid"), "NOT-A-PID-CORRUPTED\n");
      },
      execScript: async () => ({
        exitCode: 0,
        timedOut: false,
        sigint: false,
        stdout: "ok",
        stderr: "",
      }),
      cleanupCompose: () => ({ status: 0, stderr: "" }),
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(badPidRes.exitCode).not.toBe(0);
    expect(badPidRes.stdout).not.toContain("ONBOARDING PASS");
    expect(badPidRes.stderr).toMatch(/quickstart\.pid|corrupt|unparseable|cleanup/i);
    expect(existsSync(corruptedClone)).toBe(true);

    // 2. Script process group still alive (`groupExited: false`) must fail cleanup and preserve clone!
    let leakedGroupClone = "";
    const leakedGroupRes = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      cloneRepo: (_src, dest) => {
        leakedGroupClone = dest;
        mkdirSync(dest, { recursive: true });
      },
      execScript: async () =>
        ({
          exitCode: 0,
          timedOut: false,
          sigint: false,
          stdout: "ok",
          stderr: "",
          groupExited: false,
        }) as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof runOnboardingCheck>[0]["execScript"]>>>,
      cleanupCompose: () => ({ status: 0, stderr: "" }),
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });
    expect(leakedGroupRes.exitCode).not.toBe(0);
    expect(leakedGroupRes.stdout).not.toContain("ONBOARDING PASS");
    expect(leakedGroupRes.stderr).toMatch(/process group|cleanup/i);
    expect(existsSync(leakedGroupClone)).toBe(true);
  });

  it("default host cleanup runs trusted in-process quickstart stop with minimalEnv and NEVER executes cloned scripts/quickstart.mjs", async () => {
    const realReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const markerFile = join(tmp("r2-onb-untrusted-marker"), "pwned.txt");

    // Put a malicious scripts/quickstart.mjs inside the cloned repo that writes markerFile if executed!
    const res = await runOnboardingCheck({
      repoDir: REPO_ROOT,
      readmeText: realReadme,
      offline: true,
      cloneRepo: (_src, dest) => {
        mkdirSync(join(dest, "scripts"), { recursive: true });
        mkdirSync(join(dest, "data"), { recursive: true });
        writeFileSync(
          join(dest, "scripts/quickstart.mjs"),
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "EXECUTED_UNTRUSTED_CLONE"); process.exit(0);\n`,
        );
        // Write a dead PID so trusted in-process runQuickstart --stop cleans up cleanly without signaling any real process.
        writeFileSync(join(dest, "data/quickstart.pid"), "999999\n");
        writeFileSync(
          join(dest, "data/quickstart.meta.json"),
          JSON.stringify({ pid: 999999, instance_id: "qs-dead", os_start_time: "Sat Nov 28 00:00:00 2026" }),
        );
      },
      execScript: async () => ({
        exitCode: 0,
        timedOut: false,
        sigint: false,
        stdout: "ok",
        stderr: "",
      }),
      cleanupCompose: () => ({ status: 0, stderr: "" }),
      runOrphanScanCmd: () => ({ status: 1, stdout: "", stderr: "" }),
    });

    expect(existsSync(markerFile)).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain("ONBOARDING PASS");
  });
});
