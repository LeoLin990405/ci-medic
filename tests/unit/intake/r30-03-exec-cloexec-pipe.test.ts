// R30-03: a short-lived command that exits 128-255 immediately after exec is classified from a
// deterministic FD_CLOEXEC exec-error pipe (0 bytes at EOF = execve succeeded). The test does not
// inject WORKER_EXEC_CONFIRMED. The classified exit is submitted.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CommandRunnerFactory, LINUX_SUBREAPER_PY, runLocalCi } from "../../../src/intake/index.js";
import { requestHash } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const NODE_BIN = (process as unknown as { execPath: string }).execPath;

describe("R30-03 FD_CLOEXEC exec-error pipe", () => {
  it("the production subreaper pipe reports exec success for an immediate exit 200 and exec failure for a missing binary", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r30-03-py-"));
    try {
      const ran = spawnSync("python3", ["-I", "-S", "-c", LINUX_SUBREAPER_PY], {
        env: { ...process.env, CIMEDIC_SUBREAPER_EXEC_PIPE_SELFTEST: "1" },
        encoding: "utf8",
        cwd: tmp,
        timeout: 10_000,
      });
      expect(ran.status, ran.stderr || ran.stdout).toBe(0);
      expect(ran.stdout).toContain("EXEC_PIPE_OK:200");
      expect(ran.stdout).toContain("EXEC_PIPE_ERR");
      expect(LINUX_SUBREAPER_PY).toContain("FD_CLOEXEC");
      expect(LINUX_SUBREAPER_PY).toContain("errno.ESRCH");
      expect(LINUX_SUBREAPER_PY).toContain("os.setpgrp");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("a command that exits 200 immediately after exec is exec_started and the exit result is submitted", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r30-03-submit-"));
    const submitted: Array<{ key: string; body: Record<string, unknown> }> = [];
    let execStarted = 0;
    try {
      const real = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 20_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          maxWaitMs: 1_000,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;
      const code = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: { CIMEDIC_DATA_DIR: dataDir, CIMEDIC_TOKEN_OPERATOR: "op-secret-token-abcdef", LANG: "C" },
        cwd: dataDir,
        runner: {
          run: async (req) => {
            const argv = [NODE_BIN, "-e", "process.exit(200)"];
            return real.run({
              ...req,
              argv,
              expectedArgvSha256: requestHash(argv),
              onExecStarted: () => {
                execStarted += 1;
              },
            });
          },
        },
        submitGoal: async (key, body) => {
          submitted.push({ key, body });
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(execStarted, "exit 200 immediately after exec must be classified exec_started").toBe(1);
      expect(submitted, `exit result must be submitted; code=${code}`).toHaveLength(1);
      expect(code).toBe(0);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 40_000);
});
