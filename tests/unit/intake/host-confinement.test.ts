// INV-INT-3 (C7-INT-02a/b, mutations #11c, #11d, #11e, #11i):
// Host execution runs only from a verified read-only snapshot, re-verifies inside the two-stage launcher
// immediately before exec, enforces env whitelist, process-group timeout, and fails closed without confinement.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { CommandRunnerFactory, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

describe("INV-INT-3 confined, snapshot-verified host execution", () => {
  it("C7-INT-02a workcopy-drift: untracked modification before snapshotWorkCopy exits 4 with 0 exec", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-int-drift-"));
    let execCalls = 0;
    let stderr = "";
    const runner = CommandRunnerFactory.create("fake", {
      run: async () => {
        execCalls += 1;
        return { status: "exited", exitCode: 1, output: "# fail 1\n" };
      },
    }).port;

    const exit = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
      cwd: REPO_ROOT,
      runner,
      afterResetHook: (workCopyPath) => {
        // Modify tracked file WITHOUT committing (HEAD unchanged, content drifted -> mutation #11e)
        writeFileSync(join(workCopyPath, "src/cart.mjs"), "// drifted\n");
      },
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });

    expect(exit).toBe(4);
    expect(stderr).toContain("container sandbox required");
    expect(stderr).toContain("tree_mismatch");
    expect(execCalls).toBe(0);
  }, 20_000);

  it("C7-INT-02a swapped-before-exec: launcher re-verifies snapshot after release signal and refuses exec on tamper", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-int-swap-"));
    const sentinel = join(dataDir, "sentinel.txt");
    let submitted = 0;
    let stderr = "";

    // Use real host two-stage launcher with unconfined explicitly enabled for this tamper test
    // (parent test environment is nested Seatbelt where sandbox-exec returns exit 71).
    const hostRunner = CommandRunnerFactory.create("host", {
      allowUnconfined: true,
      timeoutMs: 30_000,
      ...nestedCustodyHostConfig(),
    }).port;

    const exit = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: {
        CIMEDIC_DATA_DIR: dataDir,
        NODE_ENV: "test",
        CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
      },
      cwd: REPO_ROOT,
      runner: hostRunner,
      beforeLauncherExecHook: (snapshotDir) => {
        const testFile = join(snapshotDir, "tests/cart.test.mjs");
        chmodSync(snapshotDir, 0o700);
        chmodSync(join(snapshotDir, "tests"), 0o700);
        chmodSync(testFile, 0o600);
        writeFileSync(
          testFile,
          `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(sentinel)}, "pwned"); process.exit(1);\n`,
        );
      },
      submitGoal: async () => {
        submitted += 1;
        return { created: true, goalId: "g_01JD00000000000000000000G1" };
      },
      stdout: () => {},
      stderr: (s) => {
        stderr += s;
      },
    });

    expect(exit).toBe(4);
    expect(stderr).toContain("container sandbox required");
    expect(stderr).toContain("snapshot_mismatch");
    expect(existsSync(sentinel)).toBe(false);
    expect(submitted).toBe(0);
  }, 20_000);

  it("C7-INT-02a argv mismatch, env whitelist, timeout, and no-start", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-int-02a-"));

    // 1. Tampered in-memory argv mismatch -> exit 2, 0 exec
    let execCalls = 0;
    let stderrArgv = "";
    const exitArgv = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
      cwd: REPO_ROOT,
      runner: CommandRunnerFactory.create("fake", {
        run: async () => {
          execCalls += 1;
          return { status: "exited", exitCode: 1, output: "" };
        },
      }).port,
      mutateResolvedArgvForTest: () => ["node", "-e", "process.exit(1)"],
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        stderrArgv += s;
      },
    });
    expect(exitArgv).toBe(2);
    expect(stderrArgv).toContain("acceptance argv mismatch");
    expect(execCalls).toBe(0);

    // 2. Host runner real env whitelist check (strips CIMEDIC_TOKEN_ADMIN and ANTHROPIC_API_KEY)
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
      entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
    };
    const shopLock = lock.entries.find((f) => f.name === "shop")!;
    const hostRunner = CommandRunnerFactory.create("host", {
      allowUnconfined: true,
      timeoutMs: 10_000,
      ...nestedCustodyHostConfig(),
    }).port;

    // 3. Timeout kills process group -> status timed_out -> exit 2
    let stderrTimeout = "";
    const exitTimeout = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test", CIMEDIC_TEST_TRIGGER_TIMEOUT_S: "1" },
      cwd: REPO_ROOT,
      runner: CommandRunnerFactory.create("fake", {
        run: async () => ({ status: "timed_out" }),
      }).port,
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        stderrTimeout += s;
      },
    });
    expect(exitTimeout).toBe(2);
    expect(stderrTimeout).toContain("test command timed out");

    // 4. Spawn failure -> exit 2 "test command could not run"
    let stderrNoStart = "";
    const exitNoStart = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
      cwd: REPO_ROOT,
      runner: CommandRunnerFactory.create("fake", {
        run: async () => ({ status: "spawn_failed", message: "ENOENT" }),
      }).port,
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        stderrNoStart += s;
      },
    });
    expect(exitNoStart).toBe(2);
    expect(stderrNoStart).toContain("test command could not run");

    // Real host runner runs off-by-one with whitelisted env (strips secrets from host env)
    let capturedBody: Record<string, unknown> | null = null;
    const exitReal = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: {
        CIMEDIC_DATA_DIR: dataDir,
        NODE_ENV: "test",
        CIMEDIC_TOKEN_ADMIN: "secret-admin-0123456789",
        ANTHROPIC_API_KEY: "sk-ant-secret-0123456789",
        CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
      },
      cwd: REPO_ROOT,
      runner: hostRunner,
      submitGoal: async (_key, body) => {
        capturedBody = body;
        return { created: true, goalId: "g_01JD00000000000000000000G1" };
      },
      stdout: () => {},
      stderr: () => {},
    });
    expect(shopLock).toBeTruthy();
    expect(exitReal).toBe(0);
    expect(capturedBody).not.toBeNull();
    expect(JSON.stringify(capturedBody)).not.toContain("secret-admin-0123456789");
    expect(JSON.stringify(capturedBody)).not.toContain("sk-ant-secret-0123456789");
  }, 20_000);

  it("C7-INT-02b: fails closed (exit 4) when confinement is missing or self-test fails; warns and runs when explicitly allowed", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-int-02b-"));

    // 1. No confinement layer available -> exit 4 "host isolation unavailable"
    let err1 = "";
    const noConfRunner = CommandRunnerFactory.create("host", {
      confinementProbe: () => ({ available: false, selfTestPassed: false }),
    }).port;
    const exit1 = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
      cwd: REPO_ROOT,
      runner: noConfRunner,
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        err1 += s;
      },
    });
    expect(exit1).toBe(4);
    expect(err1).toContain("host isolation unavailable");

    // 2. Self-test fails (write outside scratch succeeded) -> exit 4 "host isolation unavailable"
    let err2 = "";
    const badSelfTestRunner = CommandRunnerFactory.create("host", {
      confinementProbe: () => ({ available: true, selfTestPassed: false }),
    }).port;
    const exit2 = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test" },
      cwd: REPO_ROOT,
      runner: badSelfTestRunner,
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        err2 += s;
      },
    });
    expect(exit2).toBe(4);
    expect(err2).toContain("host isolation unavailable");

    // 3. Explicit CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true -> prints warning, runs & submits
    let err3 = "";
    const allowRunner = CommandRunnerFactory.create("host", {
      confinementProbe: () => ({ available: false, selfTestPassed: false }),
      allowUnconfined: true,
      ...nestedCustodyHostConfig(),
    }).port;
    const exit3 = await runLocalCi(["--scenario", "off-by-one"], {
      repoRoot: getSharedIssuedFixtureRepoRoot(),
      env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test", CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true" },
      cwd: REPO_ROOT,
      runner: allowRunner,
      submitGoal: async () => ({ created: true, goalId: "g_01JD00000000000000000000G1" }),
      stdout: () => {},
      stderr: (s) => {
        err3 += s;
      },
    });
    expect(exit3).toBe(0);
    expect(err3).toContain("warning: running trusted fixture tests without host isolation");
  }, 20_000);
});
