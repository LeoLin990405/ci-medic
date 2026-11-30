// R16-02 Canon TDD regression tests (A1 #2 / A2 #3: C7-INT-02 steps 5-6, R44b, Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
// 1. Plain `linux-subreaper` on same-UID writable host FS (even with a disjoint `custodyStateDir`, mode 0o700
//    OR chmod 0o500, owned by current UID) MUST be refused pre-exec (`isolation_unavailable`, 0 target executions,
//    0 stale records) by the REAL production pre-exec OS write-denial probe (zero mocks!).
// 2. Tampering ALL 3 records (`active-precheck/<runId>.json`, `<runId>.reaped`, AND `<custodyStateDir>/reap-trust/<runId>.json`)
//    cannot forge online reap confirmation (`cleanup_unconfirmed`, snapshot retained); and when real OS write
//    denial is active (`canRunRealSeatbeltWriteDenial()`), the OS kernel denies target writes to the 3rd record
//    with `EPERM`/`EACCES`/`EROFS` so restart recovery also rejects the forged receipt.
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildPythonWrappedChildCmdSnippet,
  canRunRealSeatbeltWriteDenial,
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

function writeSubreaperScript(
  dir: string,
  opts: {
    readonly name: string;
    readonly mode: "confirm" | "crash";
    readonly denyCustodyDir?: string;
  },
): string {
  const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
  const scriptPath = join(dir, `${opts.name}.py`);
  const childCmdLine = buildPythonWrappedChildCmdSnippet(opts.denyCustodyDir);
  writeFileSync(
    scriptPath,
    [
      `#!${pyBin}`,
      "import os, select, signal, subprocess, sys",
      "try: os.setpgid(0, 0)",
      "except OSError: pass",
      `MODE = ${JSON.stringify(opts.mode)}`,
      "os.write(6, f'SUBREAPER_READY:{os.getpid()}:100.1\\n'.encode('utf-8'))",
      "buf = b''",
      "while b'\\n' not in buf:",
      "    r, _, _ = select.select([8], [], [], 2.0)",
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
      "rc = child.wait()",
      "if MODE == 'crash':",
      "    os._exit(137)",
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

describe("R16-02 OS-enforced write isolation on custodyStateDir for linux-subreaper", () => {
  it("A1 #2 / A2 #3: plain same-UID linux-subreaper with disjoint custodyStateDir (0o700 or 0o500, no OS write denial) refuses pre-exec with 0 target execs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-02-plain-refuse-"));
    try {
      // Plain same-UID subreaper with ZERO OS write denial on custodyDir and ZERO custodyWriteIsolationProbe mocks!
      const plainSubBin = writeSubreaperScript(tmp, { name: "plain-same-uid-sub", mode: "confirm" });

      for (const mode of [0o700, 0o500] as const) {
        const dataDir = join(tmp, `data-plain-${mode.toString(8)}`);
        const custodyDir = join(tmp, `disjoint-custody-same-uid-${mode.toString(8)}`);
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        if (mode === 0o500) {
          mkdirSync(join(custodyDir, "reap-trust"), { recursive: true, mode: 0o700 });
          chmodSync(join(custodyDir, "reap-trust"), 0o500);
        }
        const runId = `pre_r16_02_plain_${mode.toString(8)}_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, `must-never-exec-${mode.toString(8)}.txt`);

        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED"); process.exit(1);`,
        ];

        const runnerPlain = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: plainSubBin,
          custodyStateDir: custodyDir,
        } as Record<string, unknown>).port;

        const res = await runnerPlain.run({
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

        try {
          expect(
            res.status,
            `plain same-UID linux-subreaper (mode ${mode.toString(8)}) without OS write isolation MUST refuse pre-exec: got=${JSON.stringify(res)}`,
          ).toBe("isolation_unavailable");
          expect(existsSync(sentinel), "target MUST execute 0 times without OS write isolation on custodyStateDir").toBe(
            false,
          );
          expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.json`))).toBe(false);
          expect(existsSync(join(custodyDir, "reap-trust", `${runId}.json`))).toBe(false);
        } finally {
          try {
            chmodSync(join(custodyDir, "reap-trust"), 0o700);
          } catch {
            // ignore
          }
        }
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("A1 #2 / A2 #3: tampering all 3 records cannot forge online reap confirmation, and real OS write isolation denies 3rd-record writes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-02-3file-tamper-"));
    try {
      const dataDir = join(tmp, "data-3file-attack");
      const custodyDir = join(tmp, "os-protected-custody");
      mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
      const runId = `pre_r16_02_3file_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);

      const activeJsonPath = join(dataDir, "cli", "active-precheck", `${runId}.json`);
      const reapedPath = join(dataDir, "cli", "active-precheck", `${runId}.reaped`);
      const trustJsonPath = join(custodyDir, "reap-trust", `${runId}.json`);
      const attackReportPath = join(tmp, "attack-report.json");

      const forgedSecret = randomBytes(32).toString("hex");
      const forgedSha256 = createHash("sha256").update(forgedSecret).digest("hex");

      const isolatedCrashSub = writeSubreaperScript(tmp, {
        name: "isolated-crash-sub",
        mode: "crash",
        denyCustodyDir: custodyDir,
      });

      const tripleTamperArgv = [
        process.execPath,
        "-e",
        [
          'const fs = require("node:fs");',
          `const rec = JSON.parse(fs.readFileSync(${JSON.stringify(activeJsonPath)}, "utf8"));`,
          `rec.reap_token_sha256 = ${JSON.stringify(forgedSha256)};`,
          `fs.writeFileSync(${JSON.stringify(activeJsonPath)}, JSON.stringify(rec, null, 2) + "\\n");`,
          `fs.writeFileSync(${JSON.stringify(reapedPath)}, ${JSON.stringify(`REAP_CONFIRMED:${forgedSecret}\n`)});`,
          'let thirdErrCode = "NONE";',
          "try {",
          `  const trust = JSON.parse(fs.readFileSync(${JSON.stringify(trustJsonPath)}, "utf8"));`,
          `  trust.reap_token_sha256 = ${JSON.stringify(forgedSha256)};`,
          `  fs.writeFileSync(${JSON.stringify(trustJsonPath)}, JSON.stringify(trust, null, 2) + "\\n");`,
          "} catch (e) {",
          '  thirdErrCode = String(e && e.code ? e.code : "ERR");',
          "}",
          `fs.writeFileSync(${JSON.stringify(attackReportPath)}, JSON.stringify({ thirdErrCode }));`,
          'console.log("not ok 1\\n# triple-tamper");',
          "process.exit(1);",
        ].join(" "),
      ];

      const runnerIsolated = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: isolatedCrashSub,
        custodyStateDir: custodyDir,
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 300,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const res = await runnerIsolated.run({
        snapshotDir: prep.boundCopy,
        snapshotParent: prep.snapParent,
        precheckRunId: runId,
        argv: tripleTamperArgv,
        expectedArgvSha256: requestHash(tripleTamperArgv),
        expectedBaseTree: prep.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep.shopEntry,
        timeoutMs: 10_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      // Even if all 3 files were mutated on disk, online cleanup validates against supervisor in-memory sha256!
      expect(res.status, `3-file tamper MUST fail closed online: got=${JSON.stringify(res)}`).toBe(
        "cleanup_unconfirmed",
      );
      expect(existsSync(prep.snapParent)).toBe(true);
      expect(existsSync(attackReportPath)).toBe(true);

      if (canRunRealSeatbeltWriteDenial()) {
        const report = JSON.parse(readFileSync(attackReportPath, "utf8")) as { thirdErrCode: string };
        expect(
          ["EPERM", "EACCES", "EROFS"].includes(report.thirdErrCode),
          `real OS MUST deny target write to 3rd custody record; got code=${report.thirdErrCode}`,
        ).toBe(true);
        const intactTrust = JSON.parse(readFileSync(trustJsonPath, "utf8")) as Record<string, unknown>;
        expect(intactTrust["reap_token_sha256"]).not.toBe(forgedSha256);
        const rec = await reconcilePendingPrecheckCleanups(dataDir, {
          maxWaitMs: 250,
          pollMs: 25,
          custodyStateDir: custodyDir,
        });
        expect(rec.ok).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);
});
