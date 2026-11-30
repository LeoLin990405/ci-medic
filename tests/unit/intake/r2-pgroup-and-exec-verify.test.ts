// R2-1 Canon TDD RED/GREEN tests:
// - A1 #1 / A2 C3: Process-group cleanup must return explicit confirmation; timeout/signal error must refuse
//   test result, persist recoverable cleanup state, submit 0 Goals; double SIGINT must not bypass cleanup wait.
// - A1 #2 / A2 C2: Authoritative verifyWorkCopy runs inside exec-helper immediately before spawn with 0 IPC/pause;
//   drift injected AFTER outer launcher handoff must result in 0 actual target executions.
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { CommandRunnerFactory, removeReadOnlyTree, resetFixture, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";
import { createSigintController } from "../../../src/control/index.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;

describe("R2-1 process-group cleanup confirmation, double SIGINT, and confined pre-exec verifyWorkCopy", () => {
  it("refuses test result, submits 0 Goals, and persists cleanup state when process group remains alive past wait deadline", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r2-pg-alive-"));
    const dataDir = join(tmp, "data");
    let submitted = 0;
    let stderr = "";
    try {
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (_pgid: number, _sig: "SIGKILL" | 0) => {
            // Simulate process group never disappearing (always alive on signal 0)
            return;
          },
          maxWaitMs: 60,
          pollMs: 10,
        },
      } as Record<string, unknown>).port;

      const exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test", CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true" },
        cwd: tmp,
        runner,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });

      expect(exit).not.toBe(0);
      expect(submitted).toBe(0);
      expect(stderr.toLowerCase()).toContain("cleanup unconfirmed");
      const cleanupDir = join(dataDir, "cli", "pending-cleanup");
      expect(existsSync(cleanupDir)).toBe(true);
      expect(readdirSync(cleanupDir).filter((n) => n.endsWith(".json")).length).toBeGreaterThanOrEqual(1);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 15_000);

  it("refuses test result and submits 0 Goals when signaling the process group fails with EPERM", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r2-pg-eperm-"));
    const dataDir = join(tmp, "data");
    let submitted = 0;
    let stderr = "";
    try {
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: () => {
            const err = new Error("Operation not permitted") as Error & { code: string };
            err.code = "EPERM";
            throw err;
          },
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" }),
          maxWaitMs: 60,
          pollMs: 10,
        },
      } as Record<string, unknown>).port;

      const exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: dataDir, NODE_ENV: "test", CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true" },
        cwd: tmp,
        runner,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => {},
        stderr: (s) => {
          stderr += s;
        },
      });

      expect(exit).not.toBe(0);
      expect(submitted).toBe(0);
      expect(stderr).toContain("EPERM");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 15_000);

  it("double SIGINT during active local-ci does not bypass cleanup confirmation", async () => {
    const exits: number[] = [];
    const notices: string[] = [];
    const ctrl = createSigintController({
      exit: (code: number) => {
        exits.push(code);
      },
      stderr: (s: string) => {
        notices.push(s);
      },
    });

    ctrl.beginManagedRun();
    expect(ctrl.signal.aborted).toBe(false);

    // First SIGINT aborts managed run without immediately terminating process
    ctrl.onSigint();
    expect(ctrl.signal.aborted).toBe(true);
    expect(exits).toEqual([]);

    // Second SIGINT while cleanup is still running MUST NOT call exit() early
    ctrl.onSigint();
    expect(exits).toEqual([]);
    expect(notices.join("")).toMatch(/cleanup|waiting|interrupt/i);

    // Only once managed run finishes does cleanup complete cleanly
    ctrl.endManagedRun();
    expect(exits).toEqual([]);
  });

  it("A1 #2 / A2 C2: drift injected AFTER outer launcher handoff (inside exec-helper boundary) causes 0 actual target executions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r2-exec-drift-"));
    const dataDir = join(tmp, "data");
    const sentinel = join(tmp, "target-ran.txt");
    const tamperHookScript = join(tmp, "tamper-inside-helper.mjs");
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      // Hook runs inside exec-helper AFTER launcher.mjs has already spawned it and handed off config,
      // and right BEFORE exec-helper's authoritative verifyWorkCopy + spawn.
      writeFileSync(
        tamperHookScript,
        [
          'import { chmodSync, writeFileSync } from "node:fs";',
          'import { join } from "node:path";',
          "export default function tamper(snapshotDir) {",
          '  const targetFile = join(snapshotDir, "src/cart.mjs");',
          "  chmodSync(snapshotDir, 0o700);",
          '  chmodSync(join(snapshotDir, "src"), 0o700);',
          "  chmodSync(targetFile, 0o600);",
          '  writeFileSync(targetFile, "// drifted after launcher handoff\\n");',
          "}",
        ].join("\n"),
      );

      const argv = [
        NODE_BIN,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED"); process.exit(1);`,
      ];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" as const }),
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
        } as Record<string, unknown>,
      } as Record<string, unknown>).port;

      const res = await runner.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        beforeFinalExecVerifyModule: tamperHookScript,
      } as Parameters<typeof runner.run>[0] & { beforeFinalExecVerifyModule: string });

      expect(res.status).toBe("refused");
      if (res.status === "refused") {
        expect(res.code).toBe("snapshot_mismatch");
      }
      // Target command MUST have 0 actual executions!
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1-#4 / A2-#2: shim.after_go tamper (after outer launcher release, before exec-helper verifyWorkCopy + process.execve) yields 0 target executions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r3-after-go-"));
    const dataDir = join(tmp, "data");
    const pauseDir = join(tmp, "pause");
    const sentinel = join(tmp, "execve-ran.txt");
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      const argv = [
        NODE_BIN,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, String(process.pid)); process.exit(1);`,
      ];
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" as const }),
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
        } as Record<string, unknown>,
      } as Record<string, unknown>).port;

      const runPromise = runner.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        pauseDir,
      } as Parameters<typeof runner.run>[0] & { pauseDir: string });

      // Wait until exec-helper reaches shim.after_go (AFTER outer launcher sent release)
      const readyFlag = join(pauseDir, "shim.after_go.ready");
      const goFlag = join(pauseDir, "shim.after_go.go");
      const deadline = Date.now() + 5_000;
      while (!existsSync(readyFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(existsSync(readyFlag)).toBe(true);

      // Tamper the snapshot while exec-helper is paused at shim.after_go, then release it
      const { chmodSync } = await import("node:fs");
      const targetFile = join(wc.path, "src/cart.mjs");
      chmodSync(wc.path, 0o700);
      chmodSync(join(wc.path, "src"), 0o700);
      chmodSync(targetFile, 0o600);
      writeFileSync(targetFile, "// drifted at shim.after_go\n");
      writeFileSync(goFlag, "go\n");

      const res = await runPromise;
      expect(res.status).toBe("refused");
      if (res.status === "refused") {
        expect(res.code).toBe("snapshot_mismatch");
      }
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
