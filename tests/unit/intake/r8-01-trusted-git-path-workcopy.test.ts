// R8-01 Canon TDD tests (Auditor 1 C1: C7-INT-02 steps 1-4 & 6, INV-INT-3, R44c①):
// Trojan `git` executables placed in caller PATH (both process.env.PATH and options.env.PATH),
// caller cwd, and fixture workcopy MUST execute 0 times across snapshotWorkCopy (step 1),
// launcher.mjs verifyWorkCopy (step 3), exec-helper.mjs verifyWorkCopy, and post-exec verifyWorkCopy (step 6).
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  removeReadOnlyTree,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

function writeTrojanGit(dir: string, sentinelPath: string, tag: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const gitShim = join(dir, "git");
  writeFileSync(
    gitShim,
    [
      "#!/bin/sh",
      `echo "${tag}:$PWD:$*" >> ${JSON.stringify(sentinelPath)}`,
      "exit 97",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(gitShim, 0o755);
  return gitShim;
}

describe("R8-01 trusted system git PATH isolation around snapshotWorkCopy and verifyWorkCopy", () => {
  it("A1 C1: trojan git in caller PATH (process.env & options.env) and caller cwd executes 0 times across steps 1, 3, exec-helper, and 6", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-01-trojan-git-"));
    const prevProcessPath = process.env["PATH"];
    const issuedRoot = getSharedIssuedFixtureRepoRoot();
    try {
      const trojanPathDir = join(tmp, "trojan-bin");
      const callerCwd = join(tmp, "caller-cwd");
      const dataDir = join(tmp, "data");
      const pathSentinel = join(tmp, "trojan-path-git.ran");
      const cwdSentinel = join(tmp, "trojan-cwd-git.ran");

      writeTrojanGit(trojanPathDir, pathSentinel, "TROJAN_PATH");
      writeTrojanGit(callerCwd, cwdSentinel, "TROJAN_CWD");

      const basePath = prevProcessPath ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
      const poisonedPath = `.:${trojanPathDir}:${basePath}`;

      // Poison host process.env.PATH as well as options.env.PATH (simulating untrusted caller shell PATH)
      process.env["PATH"] = poisonedPath;

      const hostRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 15_000,
        ...nestedCustodyHostConfig(),
      }).port;

      let submitted = 0;
      let errOut = "";
      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: issuedRoot,
        env: {
          PATH: poisonedPath,
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: callerCwd,
        runner: hostRunner,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });

      expect(
        existsSync(pathSentinel),
        `trojan PATH git MUST NOT execute (log=${existsSync(pathSentinel) ? readFileSync(pathSentinel, "utf8") : "none"})`,
      ).toBe(false);
      expect(
        existsSync(cwdSentinel),
        `trojan cwd git MUST NOT execute (log=${existsSync(cwdSentinel) ? readFileSync(cwdSentinel, "utf8") : "none"})`,
      ).toBe(false);
      expect(exitCode, `stderr=${errOut}`).toBe(0);
      expect(submitted).toBe(1);
      // Caller process.env.PATH MUST be restored cleanly after runLocalCi finishes!
      expect(process.env["PATH"]).toBe(poisonedPath);
    } finally {
      if (prevProcessPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = prevProcessPath;
      }
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("A1 C1: trojan git planted inside workcopy triggers tree_mismatch via real system git with 0 trojan executions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-01-workcopy-git-"));
    const prevProcessPath = process.env["PATH"];
    const issuedRoot = getSharedIssuedFixtureRepoRoot();
    try {
      const trojanPathDir = join(tmp, "trojan-bin");
      const callerCwd = join(tmp, "caller-cwd");
      const dataDir = join(tmp, "data");
      const pathSentinel = join(tmp, "trojan-path-git.ran");
      const wcSentinel = join(tmp, "trojan-workcopy-git.ran");

      writeTrojanGit(trojanPathDir, pathSentinel, "TROJAN_PATH");
      mkdirSync(callerCwd, { recursive: true, mode: 0o700 });

      const basePath = prevProcessPath ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
      const poisonedPath = `:${trojanPathDir}:.:${basePath}`;
      process.env["PATH"] = poisonedPath;

      let submitted = 0;
      let errOut = "";
      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: issuedRoot,
        env: {
          PATH: poisonedPath,
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: callerCwd,
        afterResetHook: (workCopyPath) => {
          writeTrojanGit(workCopyPath, wcSentinel, "TROJAN_WORKCOPY");
        },
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });

      expect(existsSync(wcSentinel), "trojan workcopy git MUST NOT execute").toBe(false);
      expect(existsSync(pathSentinel), "trojan PATH git MUST NOT execute").toBe(false);
      expect(exitCode, `stderr=${errOut}`).toBe(4);
      expect(errOut).toContain("tree_mismatch");
      expect(submitted).toBe(0);
    } finally {
      if (prevProcessPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = prevProcessPath;
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
