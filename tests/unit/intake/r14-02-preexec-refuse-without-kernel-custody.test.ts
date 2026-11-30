// R14-02 Canon TDD regression tests (Auditor 1 #2, Auditor 2 #4: C7-INT-02 steps 5-6, C7-INT-02b, R44b):
// When `CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED=true` is enabled and NO verifiable kernel process custody
// (`seatbelt` MAC tag, `bwrap` PID namespace, `linux-subreaper`, or custom wrapper with custody) is available:
// 1. Refuse BEFORE `exec` (`status: "isolation_unavailable"`, `0` target executions — sentinel file NOT created!).
// 2. `runLocalCi` exits `4`, submits `0` Goals, and leaves `0` stale blocking recovery records behind.
// 3. Subsequent `runLocalCi` on the SAME `dataDir` once kernel custody becomes available is NOT blocked!
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildPythonWrappedChildCmdSnippet,
  subreaperCustodyIsolationHostConfig,
} from "./subreaper-seatbelt-helper.js";

function prepareBoundSnapshot(dataDir: string, runId: string) {
  const issuedRoot = getSharedIssuedFixtureRepoRoot();
  const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
    entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
  const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
  const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
  const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
  if (!snap.ok || !snap.dir) throw new Error(`snapshot failed: ${JSON.stringify(snap)}`);

  const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
  mkdirSync(snapParent, { recursive: true, mode: 0o700 });
  const boundCopy = join(snapParent, "work");
  chmodSync(snap.dir, 0o700);
  renameSync(snap.dir, boundCopy);
  chmodSync(boundCopy, 0o500);
  writeFileSync(
    join(snapParent, ".cimedic-snapshot.json"),
    JSON.stringify({ run_id: runId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
    { mode: 0o600 },
  );
  return { shopEntry, scEntry, snapParent, boundCopy };
}

function writeMinimalConfirmSubreaper(dir: string, denyCustodyDir?: string): string {
  const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
  const scriptPath = join(dir, "r14-02-subreaper-ok.py");
  const childCmdLine = buildPythonWrappedChildCmdSnippet(denyCustodyDir);
  writeFileSync(
    scriptPath,
    [
      `#!${pyBin}`,
      "import os, select, signal, subprocess, sys, time",
      "try: os.setpgid(0, 0)",
      "except OSError: pass",
      "os.write(6, f'SUBREAPER_READY:{os.getpid()}:100.1\\n'.encode('utf-8'))",
      "buf = b''",
      "while b'\\n' not in buf:",
      "    r, _, _ = select.select([8], [], [], 1.0)",
      "    if not r: break",
      "    ch = os.read(8, 256)",
      "    if not ch: break",
      "    buf += ch",
      "try: os.close(8)",
      "except OSError: pass",
      "line = buf.decode('utf-8', 'replace').strip()",
      "if not (line == 'GO' or line.startswith('GO:')):",
      "    sys.exit(99)",
      "tok = line[3:] if line.startswith('GO:') else ''",
      childCmdLine,
      "child = subprocess.Popen(child_cmd, pass_fds=(3, 4, 5), preexec_fn=os.setpgrp)",
      "for _fd in (3, 4, 5):",
      "    try: os.close(_fd)",
      "    except OSError: pass",
      "os.write(6, f'SUBREAPER_META:{os.getpid()}:100.1:{child.pid}:100.2\\n'.encode('utf-8'))",
      "os.write(6, b'WORKER_EXEC_CONFIRMED\\n')",
      "rc = child.wait()",
      "receipt = f'REAP_CONFIRMED:{tok}\\n' if tok else 'REAP_CONFIRMED\\n'",
      "try:",
      "    os.write(7, receipt.encode('utf-8'))",
      "    os.fsync(7)",
      "except OSError: pass",
      "os.write(6, receipt.encode('utf-8'))",
      "sys.exit(rc if rc >= 0 else 128 + (-rc))",
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe("R14-02 pre-exec refusal (0 executions, 0 stale records) when kernel process custody is absent", () => {
  it("A1 #2 / A2 #4: refuses BEFORE exec with 0 side effects and exit 4 when allowUnconfined lacks kernel custody, leaving dataDir unblocked for subsequent runs with custody", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-02-preexec-custody-"));
    try {
      const dataDir = join(tmp, "shared-data");
      const sentinelFile = join(tmp, "must-never-be-created.txt");
      const runId = `pre_r14_02_zero_exec_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const argv = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinelFile)}, "EXECUTED"); console.log("not ok 1"); process.exit(1);`,
      ];

      const runnerNoCustody = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: false, kind: "none" }),
      } as Record<string, unknown>).port;

      // 1. Direct CommandRunner.run -> refuses BEFORE exec (`isolation_unavailable`), sentinel NOT created, 0 active records!
      const runRes = await runnerNoCustody.run({
        snapshotDir: prep.boundCopy,
        snapshotParent: prep.snapParent,
        precheckRunId: runId,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: prep.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep.shopEntry,
        timeoutMs: 10_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(runRes.status, `must refuse pre-exec without kernel custody: got=${JSON.stringify(runRes)}`).toBe(
        "isolation_unavailable",
      );
      expect(existsSync(sentinelFile), "target command MUST execute 0 times (sentinel MUST NOT exist)").toBe(false);
      expect(
        existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`)),
        "pre-exec refusal MUST NOT leave a blocking active-precheck record behind",
      ).toBe(false);

      // 2. End-to-end runLocalCi WITHOUT kernel custody -> exits 4, submits 0 Goals, leaves 0 blocking records!
      const cliDataDir = join(tmp, "cli-shared-data");
      let submittedNoCust = 0;
      let errNoCust = "";
      const codeNoCust = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: cliDataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerNoCustody,
        submitGoal: async () => {
          submittedNoCust += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errNoCust += s;
        },
      });
      expect(codeNoCust, `stderr=${errNoCust}`).toBe(4);
      expect(submittedNoCust).toBe(0);

      // Startup recovery on `cliDataDir` MUST be completely clean (0 stale scope-flock records blocking next run)!
      const recAfterRefusal = await reconcilePendingPrecheckCleanups(cliDataDir, { maxWaitMs: 200, pollMs: 25 });
      expect(recAfterRefusal.ok, `no stale blocking records after pre-exec refusal: ${JSON.stringify(recAfterRefusal)}`).toBe(
        true,
      );

      // 3. Subsequent runLocalCi on the EXACT SAME `cliDataDir` once kernel custody + OS-isolated trust root IS available succeeds cleanly!
      const custodyDir = join(tmp, "custody-trust-r14-02");
      mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
      const subBin = writeMinimalConfirmSubreaper(tmp, custodyDir);
      const runnerWithCustody = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subBin,
        custodyStateDir: custodyDir,
        ...subreaperCustodyIsolationHostConfig(),
      } as Record<string, unknown>).port;

      let submittedOk = 0;
      let errOk = "";
      const codeOk = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: cliDataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerWithCustody,
        submitGoal: async () => {
          submittedOk += 1;
          return { created: true, goalId: "g_01JD0000000000000000R1402A" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOk += s;
        },
      });
      expect(codeOk, `subsequent run with kernel custody must not be blocked; stderr=${errOk}`).toBe(0);
      expect(submittedOk).toBe(1);
      expect(errOk).toContain("warning: running trusted fixture tests without host isolation");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
