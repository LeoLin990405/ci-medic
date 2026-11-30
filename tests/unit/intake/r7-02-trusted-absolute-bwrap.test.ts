// R7-02 Canon TDD tests (A1 C3, A2 #2: C7-INT-02 steps 2-5, INV-INT-3, design D-7):
// 1. Neither command-runner-factory.ts, launcher.mjs, nor server.ts invokes bare "bwrap" via PATH.
// 2. resolveTrustedBwrapBinary resolves ONLY from fixed system paths ["/usr/bin/bwrap", "/bin/bwrap"]
//    (or an explicitly verified absolute test path when nodeEnv !== "production"), enforcing lstat/stat
//    regular executable, non-world-writable, non-symlink, and uid === 0 in production.
// 3. Probe and formal launch in launcher.mjs reuse the EXACT same verified absolute bwrap binaryPath
//    resolved BEFORE entering snapshot cwd; decoy "bwrap" on PATH executes 0 times; missing/unverified
//    bwrap fails closed with exit 4 (isolation_unavailable) and 0 target executions.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  CommandRunnerFactory,
  removeReadOnlyTree,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

describe("R7-02 trusted absolute bwrap resolution reused identically by probe and launcher", () => {
  it("A1 C3 / A2 #2: no bare 'bwrap' PATH execution in launcher.mjs, command-runner-factory.ts, or server.ts", () => {
    const launcherSrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs"), "utf8");
    const factorySrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/command-runner-factory.ts"), "utf8");
    const serverSrc = readFileSync(join(REPO_ROOT, "src/control/adapters/http/server.ts"), "utf8");

    expect(launcherSrc).not.toMatch(/cmd\s*=\s*["']bwrap["']/);
    expect(factorySrc).not.toMatch(/spawnSync\(\s*["']bwrap["']/);
    expect(serverSrc).not.toMatch(/execProbe(?:Async)?\(\s*["']bwrap["']/);
    expect(serverSrc).not.toMatch(/runBoundedStep\(\s*["']bwrap["']/);
  });

  it("A1 C3 / A2 #2: resolveTrustedBwrapBinary validates fixed system paths, rejects symlinks, world-writable, non-executable, and non-root in prod", () => {
    const resolveBwrap = (intake as Record<string, unknown>)["resolveTrustedBwrapBinary"] as
      | ((opts?: Record<string, unknown>) => string | null)
      | undefined;
    expect(typeof resolveBwrap, "resolveTrustedBwrapBinary must be exported from src/intake/index.ts").toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-02-bwrap-"));
    try {
      const fakeGood = join(tmp, "bwrap-good");
      writeFileSync(fakeGood, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      chmodSync(fakeGood, 0o755);

      const fakeWorldWritable = join(tmp, "bwrap-ww");
      writeFileSync(fakeWorldWritable, "#!/bin/sh\nexit 0\n", { mode: 0o777 });
      chmodSync(fakeWorldWritable, 0o777);

      const fakeNoExec = join(tmp, "bwrap-noexec");
      writeFileSync(fakeNoExec, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      chmodSync(fakeNoExec, 0o644);

      const fakeSymlink = join(tmp, "bwrap-sym");
      symlinkSync(fakeGood, fakeSymlink);

      // World-writable, non-executable, symlink, and relative paths MUST be rejected
      expect(resolveBwrap!({ explicitTestPath: fakeWorldWritable, nodeEnv: "test" })).toBeNull();
      expect(resolveBwrap!({ explicitTestPath: fakeNoExec, nodeEnv: "test" })).toBeNull();
      expect(resolveBwrap!({ explicitTestPath: fakeSymlink, nodeEnv: "test" })).toBeNull();
      expect(resolveBwrap!({ explicitTestPath: "bwrap", nodeEnv: "test" })).toBeNull();
      expect(resolveBwrap!({ explicitTestPath: "./bwrap", nodeEnv: "test" })).toBeNull();

      // Explicit test path MUST be ignored/rejected in production!
      expect(resolveBwrap!({ explicitTestPath: fakeGood, nodeEnv: "production" })).toBeNull();

      // Valid test-injected absolute binary accepted in non-prod test mode
      const resolvedTest = resolveBwrap!({ explicitTestPath: fakeGood, nodeEnv: "test" });
      expect(typeof resolvedTest).toBe("string");
      expect(resolvedTest!.startsWith("/")).toBe(true);

      // Fixed system path verified with root uid === 0, 0o755 regular non-symlink succeeds
      const sysResolved = resolveBwrap!({
        nodeEnv: "production",
        lstatFn: (p: string) => {
          if (p === "/usr/bin/bwrap") {
            return { isSymbolicLink: () => false, isFile: () => true, mode: 0o100755, uid: 0 };
          }
          const e = new Error("ENOENT") as Error & { code: string };
          e.code = "ENOENT";
          throw e;
        },
        statFn: () => ({ isFile: () => true, mode: 0o100755, uid: 0 }),
        realpathFn: (p: string) => p,
      });
      expect(sysResolved).toBe("/usr/bin/bwrap");

      // Non-root uid !== 0 on system path in production MUST be rejected!
      const nonRootSys = resolveBwrap!({
        nodeEnv: "production",
        lstatFn: () => ({ isSymbolicLink: () => false, isFile: () => true, mode: 0o100755, uid: 1000 }),
        statFn: () => ({ isFile: () => true, mode: 0o100755, uid: 1000 }),
        realpathFn: (p: string) => p,
      });
      expect(nonRootSys).toBeNull();
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A1 C3 / A2 #2: probe and formal launch reuse the same verified absolute bwrap binaryPath; decoy PATH bwrap executes 0 times; unverified bwrap fails closed with exit 4", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-02-reuse-"));
    try {
      const decoyBinDir = join(tmp, "decoy-bin");
      mkdirSync(decoyBinDir, { recursive: true, mode: 0o700 });
      const decoyProbeFile = join(tmp, "decoy-bwrap-ran.txt");
      const decoyBwrap = join(decoyBinDir, "bwrap");
      writeFileSync(
        decoyBwrap,
        ["#!/bin/sh", `echo "DECOY" >> ${JSON.stringify(decoyProbeFile)}`, "exit 0", ""].join("\n"),
        { mode: 0o755 },
      );
      chmodSync(decoyBwrap, 0o755);

      // (a) When probe reports kind:"bwrap" WITHOUT a verified absolute binaryPath -> MUST fail closed (exit 4, 0 exec, 0 decoy!)
      const dataDir1 = join(tmp, "data1");
      const badRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: false,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "bwrap" }),
      }).port;

      let submitted1 = 0;
      let err1 = "";
      const exit1 = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: `${decoyBinDir}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir1,
        },
        cwd: tmp,
        runner: badRunner,
        submitGoal: async () => {
          submitted1 += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          err1 += s;
        },
      });
      expect(exit1, `stderr=${err1}`).toBe(4);
      expect(submitted1).toBe(0);
      expect(existsSync(decoyProbeFile), "decoy PATH bwrap MUST execute 0 times").toBe(false);

      // (b) When probe returns a verified absolute binaryPath (test wrapper), launcher MUST invoke THAT EXACT absolute binary!
      const trustedDir = join(tmp, "trusted-bwrap-dir");
      mkdirSync(trustedDir, { recursive: true, mode: 0o700 });
      const invokedLog = join(tmp, "trusted-bwrap-invoked.txt");
      const fakeTrustedBwrap = join(trustedDir, "bwrap");
      // Minimal test double simulating bwrap: logs its own $0 and args, skips bwrap flags, execs inner command!
      writeFileSync(
        fakeTrustedBwrap,
        [
          "#!/bin/sh",
          `echo "$0|$*" >> ${JSON.stringify(invokedLog)}`,
          // Strip bwrap flags until the node binary path appears
          'while [ $# -gt 0 ]; do',
          '  case "$1" in',
          '    --ro-bind|--ro-bind-try|--bind) shift 3 ;;',
          '    --dev|--proc|--tmpfs|--dir|--remount-ro) shift 2 ;;',
          '    --unshare-net|--unshare-ipc|--unshare-uts|--unshare-pid|--die-with-parent) shift 1 ;;',
          '    *) break ;;',
          '  esac',
          'done',
          'exec "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      chmodSync(fakeTrustedBwrap, 0o755);

      const dataDir2 = join(tmp, "data2");
      const runnerWithVerifiedPath = CommandRunnerFactory.create("host", {
        allowUnconfined: false,
        confinementProbe: () => ({
          available: true,
          selfTestPassed: true,
          kind: "bwrap",
          binaryPath: fakeTrustedBwrap,
        }),
      }).port;

      let err2 = "";
      const exit2 = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: `${decoyBinDir}:${process.env["PATH"] ?? "/usr/bin:/bin"}`,
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir2,
        },
        cwd: tmp,
        runner: runnerWithVerifiedPath,
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
        stdout: () => undefined,
        stderr: (s) => {
          err2 += s;
        },
      });
      // Our fake wrapper didn't block outsideProbeFile, so exec-helper rejects confinement_failed -> exit 4!
      // Crucially, launcher MUST have invoked fakeTrustedBwrap (exact absolute path + --unshare-pid --die-with-parent)
      // and NEVER decoyBwrap on PATH!
      expect(exit2, `stderr=${err2}`).toBe(4);
      expect(existsSync(decoyProbeFile), "decoy PATH bwrap MUST STILL execute 0 times").toBe(false);
      expect(existsSync(invokedLog), "launcher MUST invoke the exact verified absolute bwrap binaryPath").toBe(true);
      const logLine = readFileSync(invokedLog, "utf8");
      expect(logLine).toContain(fakeTrustedBwrap);
      expect(logLine).toContain("--unshare-pid");
      expect(logLine).toContain("--die-with-parent");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
