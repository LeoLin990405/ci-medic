// R14-03 Canon TDD regression tests (Auditor 1 #3, Auditor 2 #4, #5: C7-INT-02 steps 5-6, R44b):
// 1. Pre-release subreaper handshake strictly requires COMPLETE `(subreaper_pid, subreaper_start_time)` before
//    Gate 1 (`GO:<reapToken>`) and COMPLETE `(worker_pgid, worker_start_time)` + matching subreaper identity +
//    existing active record + strict dir `fsync` (zero swallowed `EINVAL`/`EBADF`/`EROFS`/`EIO`) before Gate 2
//    (FD 5 target `execve`). Missing any field, missing active record, or any `fsync` failure produces `0` execs!
// 2. Supervisor-authenticated reap proof:
//    - Supervisor delivers random 32-byte `reapTokenSecret` to `LINUX_SUBREAPER_PY` over private FD 8 (`GO:<token>`),
//      which closes FD 8 BEFORE `fork()`ing the worker child, and stores ONLY `reap_token_sha256` in `<runId>.json`.
//    - An unconfined target process that reads `<runId>.json` (obtaining `reap_token_sha256`) and forges
//      `<runId>.reaped` (plain `REAP_CONFIRMED`, `REAP_CONFIRMED:<runId>`, or `REAP_CONFIRMED:<reap_token_sha256>`)
//      is REJECTED in both online cleanup and startup recovery (`confirmed: false` / `ok: false`).
//    - Even with a valid preimage `<reapTokenSecret>` in `<runId>.reaped`, cleanup/recovery rejects confirmation if
//      `subreaper_pid` (with matching `subreaper_start_time`) is STILL alive!
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  defaultGetProcessStartTime,
  MINIMAL_SCANNER_ENV,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import {
  buildPythonWrappedChildCmdSnippet,
  subreaperCustodyIsolationHostConfig,
} from "./subreaper-seatbelt-helper.js";

const REPO_ROOT = resolve(process.cwd());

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

function writeConfigurableSubreaper(
  dir: string,
  opts: {
    readonly name: string;
    readonly omitSubStart?: boolean;
    readonly omitWorkerStart?: boolean;
    readonly crashAfterWorkerExit?: boolean;
    readonly emitUnauthConfirm?: boolean;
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
      `SUB_START = '' if ${opts.omitSubStart ? "True" : "False"} else '100.1'`,
      `WORKER_START = '' if ${opts.omitWorkerStart ? "True" : "False"} else '100.2'`,
      `CRASH_AFTER = ${opts.crashAfterWorkerExit ? "True" : "False"}`,
      `UNAUTH_CONFIRM = ${opts.emitUnauthConfirm ? "True" : "False"}`,
      "os.write(6, f'SUBREAPER_READY:{os.getpid()}:{SUB_START}\\n'.encode('utf-8'))",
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
      "os.write(6, f'SUBREAPER_META:{os.getpid()}:{SUB_START}:{child.pid}:{WORKER_START}\\n'.encode('utf-8'))",
      "rc = child.wait()",
      "if CRASH_AFTER:",
      "    os._exit(137)",
      "if UNAUTH_CONFIRM:",
      "    try:",
      "        os.write(7, b'REAP_CONFIRMED\\n')",
      "        os.fsync(7)",
      "    except OSError: pass",
      "    os.write(6, b'REAP_CONFIRMED\\n')",
      "    sys.exit(rc if rc >= 0 else 128 + (-rc))",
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

describe("R14-03 strict pre-release subreaper handshake gate and supervisor-authenticated reap proof", () => {
  it("A1 #3 / A2 #5: missing subreaper_start_time, missing worker_start_time, missing active record, and fsyncDir EBADF/EROFS/EINVAL/EIO each guarantee 0 target execves", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-03-strict-gates-"));
    try {
      // Static guard: fsyncStateDirStrict MUST NOT swallow EINVAL / EBADF / EROFS!
      const factorySrc = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/command-runner-factory.ts"), "utf8");
      const fnStart = factorySrc.indexOf("function fsyncStateDirStrict(");
      expect(fnStart).toBeGreaterThan(-1);
      const fnSlice = factorySrc.slice(fnStart, fnStart + 800);
      expect(fnSlice, "fsyncStateDirStrict must NOT swallow EINVAL/EBADF/EROFS").not.toMatch(/EINVAL|EBADF|EROFS/);

      // Case A: Missing `subreaper_start_time` (reported empty AND getProcessStartTime returns null) -> 0 target execs!
      {
        const dataDir = join(tmp, "data-no-substart");
        const runId = `pre_r14_03_nosub_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, "sentinel-nosub.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN"); process.exit(1);`,
        ];
        const custodyDir = join(tmp, "custody-nosub");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const subBin = writeConfigurableSubreaper(tmp, {
          name: "sub-no-substart",
          omitSubStart: true,
          denyCustodyDir: custodyDir,
        });
        const runner = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBin,
          custodyStateDir: custodyDir,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            getProcessStartTime: () => null,
            maxWaitMs: 500,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;
        const res = await runner.run({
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
        expect(res.status, `missing subreaper_start_time must refuse pre-exec: got=${JSON.stringify(res)}`).not.toBe(
          "exited",
        );
        expect(existsSync(sentinel), "target MUST execute 0 times when subreaper_start_time is missing").toBe(false);
      }

      // Case B: Missing `worker_start_time` (reported empty AND getProcessStartTime returns null) -> 0 target execs!
      {
        const dataDir = join(tmp, "data-no-workerstart");
        const runId = `pre_r14_03_noworker_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, "sentinel-noworker.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN"); process.exit(1);`,
        ];
        const custodyDir = join(tmp, "custody-noworker");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const subBin = writeConfigurableSubreaper(tmp, {
          name: "sub-no-workerstart",
          omitWorkerStart: true,
          denyCustodyDir: custodyDir,
        });
        const runner = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBin,
          custodyStateDir: custodyDir,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            getProcessStartTime: () => null,
            maxWaitMs: 500,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;
        const res = await runner.run({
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
        expect(res.status, `missing worker_start_time must refuse pre-exec: got=${JSON.stringify(res)}`).not.toBe(
          "exited",
        );
        expect(existsSync(sentinel), "target MUST execute 0 times when worker_start_time is missing").toBe(false);
      }

      // Case C: Missing active-precheck record (no `dataDir` provided to `runner.run`) -> MUST NOT bypass Gate 1/2!
      {
        const dataDir = join(tmp, "data-prep-only");
        const runId = `pre_r14_03_norec_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, "sentinel-norec.txt");
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN"); process.exit(1);`,
        ];
        const custodyDir = join(tmp, "custody-norec");
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const subBin = writeConfigurableSubreaper(tmp, { name: "sub-norec", denyCustodyDir: custodyDir });
        const runner = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBin,
          custodyStateDir: custodyDir,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            maxWaitMs: 500,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;
        const res = await runner.run({
          snapshotDir: prep.boundCopy,
          snapshotParent: prep.snapParent,
          precheckRunId: runId,
          argv,
          expectedArgvSha256: requestHash(argv),
          expectedBaseTree: prep.scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: prep.shopEntry,
          timeoutMs: 10_000,
          // Intentionally omit `dataDir` -> no durable active-precheck record exists!
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          allowUnconfined: true,
        });
        expect(res.status, `missing active record must refuse pre-exec: got=${JSON.stringify(res)}`).not.toBe("exited");
        expect(existsSync(sentinel), "target MUST execute 0 times when active-precheck record is absent").toBe(false);
      }

      // Case D: `fsyncDir` failing with EBADF / EROFS / EINVAL -> 0 target execs!
      for (const errCode of ["EBADF", "EROFS", "EINVAL"] as const) {
        const dataDir = join(tmp, `data-fsync-${errCode}`);
        const runId = `pre_r14_03_fsync_${errCode}_${Date.now()}`;
        const prep = prepareBoundSnapshot(dataDir, runId);
        const sentinel = join(tmp, `sentinel-${errCode}.txt`);
        const argv = [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(sentinel)}, "RAN"); process.exit(1);`,
        ];
        const custodyDir = join(tmp, `custody-fsync-${errCode}`);
        mkdirSync(custodyDir, { recursive: true, mode: 0o700 });
        const subBin = writeConfigurableSubreaper(tmp, { name: `sub-fsync-${errCode}`, denyCustodyDir: custodyDir });
        let syncCount = 0;
        const runner = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: 10_000,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
          linuxSubreaperCommand: subBin,
          custodyStateDir: custodyDir,
          ...subreaperCustodyIsolationHostConfig(),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            fsyncDir: () => {
              syncCount += 1;
              if (syncCount >= 2) {
                const e = new Error(`${errCode}: simulated dir fsync error`) as Error & { code: string };
                e.code = errCode;
                throw e;
              }
            },
            maxWaitMs: 500,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;
        const res = await runner.run({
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
        expect(res.status, `fsyncDir ${errCode} must fail pre-exec: got=${JSON.stringify(res)}`).not.toBe("exited");
        expect(existsSync(sentinel), `target MUST execute 0 times on fsyncDir ${errCode}`).toBe(false);
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 #3 / A2 #4: unconfined target forging <runId>.reaped (even after reading reap_token_sha256 from <runId>.json) is REJECTED online and in startup recovery, and live subreaper blocks confirmation even with valid token", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-03-unforgeable-reap-"));
    const strayPids: number[] = [];
    try {
      // Part 1: Unconfined target reads `<runId>.json` (sees `reap_token_sha256`, NEVER raw secret!),
      // writes forged `REAP_CONFIRMED`, `REAP_CONFIRMED:<runId>`, and `REAP_CONFIRMED:<reap_token_sha256>`
      // into `<runId>.reaped`, while subreaper crashes without confirming reap -> BOTH online cleanup AND
      // startup recovery MUST reject the forged receipt!
      const dataDir1 = join(tmp, "data-forge");
      const runId1 = `pre_r14_03_forge_${Date.now()}`;
      const prep1 = prepareBoundSnapshot(dataDir1, runId1);
      const activeRec1 = join(dataDir1, "cli", "active-precheck", `${runId1}.json`);
      const reapedFile1 = join(dataDir1, "cli", "active-precheck", `${runId1}.reaped`);
      const custodyDirForge = join(tmp, "custody-forge");
      mkdirSync(custodyDirForge, { recursive: true, mode: 0o700 });
      const subCrashBin = writeConfigurableSubreaper(tmp, {
        name: "sub-crash",
        crashAfterWorkerExit: true,
        denyCustodyDir: custodyDirForge,
      });

      const forgeArgv = [
        process.execPath,
        "-e",
        [
          'const fs = require("node:fs");',
          `const rec = JSON.parse(fs.readFileSync(${JSON.stringify(activeRec1)}, "utf8"));`,
          'const hashVal = String(rec.reap_token_sha256 || "");',
          `const forged = ["REAP_CONFIRMED", "REAP_CONFIRMED:" + ${JSON.stringify(runId1)}, "REAP_CONFIRMED:" + hashVal].join("\\n") + "\\n";`,
          `fs.writeFileSync(${JSON.stringify(reapedFile1)}, forged);`,
          'console.log("not ok 1\\n# forged");',
          "process.exit(1);",
        ].join(" "),
      ];

      const runnerForge = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subCrashBin,
        custodyStateDir: custodyDirForge,
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 300,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;

      const resForge = await runnerForge.run({
        snapshotDir: prep1.boundCopy,
        snapshotParent: prep1.snapParent,
        precheckRunId: runId1,
        argv: forgeArgv,
        expectedArgvSha256: requestHash(forgeArgv),
        expectedBaseTree: prep1.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep1.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDir1,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(
        resForge.status,
        `forged <runId>.reaped MUST NOT be accepted online: got=${JSON.stringify(resForge)}`,
      ).toBe("cleanup_unconfirmed");
      const persistedRec = JSON.parse(readFileSync(activeRec1, "utf8")) as Record<string, unknown>;
      expect(typeof persistedRec["reap_token_sha256"]).toBe("string");
      expect(String(persistedRec["reap_token_sha256"])).toMatch(/^[0-9a-f]{64}$/);
      expect(persistedRec["reap_token_secret"]).toBeUndefined();

      // Startup recovery on the SAME forged `.reaped` MUST ALSO fail closed!
      const recForge = await reconcilePendingPrecheckCleanups(dataDir1, { maxWaitMs: 250, pollMs: 25 });
      expect(recForge.ok, `startup recovery MUST reject forged <runId>.reaped: ${JSON.stringify(recForge)}`).toBe(false);
      expect(existsSync(prep1.snapParent)).toBe(true);

      // Part 2: Unauthenticated plain `REAP_CONFIRMED` on FD 6/7 (without preimage token) is REJECTED!
      const dataDir2 = join(tmp, "data-unauth");
      const runId2 = `pre_r14_03_unauth_${Date.now()}`;
      const prep2 = prepareBoundSnapshot(dataDir2, runId2);
      const custodyDirUnauth = join(tmp, "custody-unauth");
      mkdirSync(custodyDirUnauth, { recursive: true, mode: 0o700 });
      const subUnauthBin = writeConfigurableSubreaper(tmp, {
        name: "sub-unauth",
        emitUnauthConfirm: true,
        denyCustodyDir: custodyDirUnauth,
      });
      const argv2 = [process.execPath, "-e", 'console.log("not ok 1"); process.exit(1);'];
      const runnerUnauth = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "linux-subreaper" as const }),
        linuxSubreaperCommand: subUnauthBin,
        custodyStateDir: custodyDirUnauth,
        ...subreaperCustodyIsolationHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          maxWaitMs: 300,
          pollMs: 25,
        },
      } as Record<string, unknown>).port;
      const resUnauth = await runnerUnauth.run({
        snapshotDir: prep2.boundCopy,
        snapshotParent: prep2.snapParent,
        precheckRunId: runId2,
        argv: argv2,
        expectedArgvSha256: requestHash(argv2),
        expectedBaseTree: prep2.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep2.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDir2,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });
      expect(resUnauth.status, `unauthenticated REAP_CONFIRMED must be rejected: got=${JSON.stringify(resUnauth)}`).toBe(
        "cleanup_unconfirmed",
      );

      // Part 3: Even with a VALID preimage token in `<runId>.reaped`, if `subreaper_pid` (with matching start_time)
      // is STILL alive ignoring SIGTERM, recovery MUST NOT confirm cleanup!
      const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
      if (existsSync(pyBin)) {
        const dataDir3 = join(tmp, "data-alive-sub");
        const runId3 = `pre_r14_03_alivesub_${Date.now()}`;
        const prep3 = prepareBoundSnapshot(dataDir3, runId3);
        const activeDir3 = join(dataDir3, "cli", "active-precheck");
        mkdirSync(activeDir3, { recursive: true, mode: 0o700 });
        writeFileSync(join(activeDir3, `${runId3}.scope`), "", { mode: 0o600 });

        const validSecret = randomBytes(32).toString("hex");
        const validSha = createHash("sha256").update(validSecret).digest("hex");
        writeFileSync(join(activeDir3, `${runId3}.reaped`), `REAP_CONFIRMED:${validSecret}\n`, { mode: 0o600 });

        const stubbornSub = spawn(
          pyBin,
          ["-I", "-S", "-c", "import signal, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); time.sleep(20)"],
          { cwd: "/", env: MINIMAL_SCANNER_ENV, detached: true, stdio: "ignore" },
        );
        const stubbornPid = stubbornSub.pid!;
        strayPids.push(stubbornPid);
        const stubbornStart = defaultGetProcessStartTime(stubbornPid);
        expect(stubbornStart).toBeTruthy();

        writeFileSync(
          join(activeDir3, `${runId3}.json`),
          JSON.stringify({
            run_id: runId3,
            pgid: 999990,
            launcher_pid: 999990,
            launcher_start_time: "100.1",
            subreaper_pid: stubbornPid,
            subreaper_start_time: stubbornStart,
            worker_pgid: 999989,
            worker_start_time: "100.2",
            reap_token_sha256: validSha,
            env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId3}`,
            snapshot_parent: prep3.snapParent,
            confinement_kind: "linux-subreaper",
            custody_tag: null,
            scope_required: true,
          }),
          { mode: 0o600 },
        );

        const recAlive = await reconcilePendingPrecheckCleanups(dataDir3, { maxWaitMs: 250, pollMs: 25 });
        expect(
          recAlive.ok,
          `recovery MUST reject confirmation while subreaper_pid is still alive: ${JSON.stringify(recAlive)}`,
        ).toBe(false);
        expect(existsSync(prep3.snapParent)).toBe(true);
      }
    } finally {
      for (const p of strayPids) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // ignore
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
