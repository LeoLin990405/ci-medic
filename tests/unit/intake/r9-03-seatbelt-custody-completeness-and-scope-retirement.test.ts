// R9-03 TDD regression tests (Auditor 1 C2 / Auditor 2 #3 & #4):
// 1. Fail-closed macOS Seatbelt custody & proc_listpids completeness:
//    - proc_listpids returning 0 bytes -> UNVERIFIED (never confirmed_empty).
//    - proc_listpids returning full/truncated buffer -> dynamically re-grows and scans all PIDs;
//      if persistently truncated -> UNVERIFIED.
//    - Unattributable PID (both run tag AND negative-control tag denied, rc==1 && rc_ctrl==1)
//      at/after minStartTime (or with no minStartTime) -> UNVERIFIED:unattributable_seatbelt_pid (never excluded!).
//    - In-scanner PID handoff race (PID disappears / new PID appears during sweep) -> automatic re-scan
//      catches handed-off descendant; continuous churn fails closed UNVERIFIED.
//    - Real positive Seatbelt attribution control check fails closed when custody cannot match confined child.
// 2. Supervisor 2-sweep quiescent confirmation catches descendant handoff across normal exit, timeout,
//    signal cancel, and startup crash recovery.
// 3. Recoverable `.scope` vs `active-precheck` / recovery-record retirement ordering (A2 #4):
//    - Normal stop unlinks `active-precheck/<runId>.json` BEFORE unlinking `<runId>.scope`; if record
//      unlink fails, `.scope` is retained on disk and `cleanup_unconfirmed` is returned so next startup recovers cleanly.
//    - Startup recovery (`reconcilePendingPrecheckCleanups`) retains `<runId>.scope` and `<runId>.lock`
//      when record unlink fails (never pushing runId to `recovered`), so a subsequent retry succeeds cleanly.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSeatbeltCustodyTag,
  buildSeatbeltProfile,
  CommandRunnerFactory,
  DARWIN_PROCARGS2_SCANNER_PY,
  DARWIN_SEATBELT_CUSTODY_SCANNER_PY,
  defaultGetProcessStartTime,
  defaultScanSeatbeltCustodyDescendants,
  defaultVerifySeatbeltCustody,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  type DescendantScanResult,
} from "../../../src/intake/index.js";
import * as intake from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const REPO_ROOT = resolve(process.cwd());
const NODE_BIN = process.execPath;

function runDarwinPyScannerWithFakeLibc(
  scannerSource: string,
  scenarioCode: string,
  argv: string[],
): { status: number | null; stdout: string; stderr: string } {
  // Executes the EXACT production Python scanner code in an isolated /usr/bin/python3 process
  // with a deterministic fake libc object injected via ctypes.CDLL so we test real buffer growth,
  // zero-byte handling, unattributable (1,1) PIDs, and PID handoff races with 0 host flakiness.
  const driver = [
    "import ctypes, errno, os, struct, sys",
    scenarioCode,
    "ctypes.CDLL = lambda path, use_errno=False: _fake_libc",
    "ctypes.get_errno = lambda: _fake_libc._errno",
    "sys.argv = ['scanner.py'] + sys.argv[1:]",
    `exec(${JSON.stringify(scannerSource)}, {'__name__': '__main__'})`,
  ].join("\n");
  const r = spawnSync("/usr/bin/python3", ["-I", "-S", "-c", driver, ...argv], {
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function makeFakeLibcBase(extraBody: string): string {
  return [
    "class _FakeFn:",
    "    def __init__(self, fn):",
    "        self._fn = fn",
    "        self.argtypes = None",
    "        self.restype = None",
    "    def __call__(self, *args):",
    "        return self._fn(*args)",
    "def _make_kinfo(tv_sec, tv_usec, p_flag=0, p_stat=2):",
    "    buf = bytearray(648)",
    "    struct.pack_into('<qi', buf, 0, tv_sec, tv_usec)",
    "    struct.pack_into('<i', buf, 32, p_flag)",
    "    buf[36] = p_stat",
    "    return bytes(buf)",
    "class _FakeLibc:",
    "    def __init__(self):",
    "        self._errno = 0",
    "        self.list_calls = 0",
    "        self.sandbox_check = _FakeFn(self._sandbox_check)",
    "    def _kinfo_for(self, pid):",
    "        return _make_kinfo(1700000100, 500)",
    "    def _env_for(self, pid):",
    "        raw = struct.pack('<i', 1) + b'/bin/true\\x00arg0\\x00PATH=/usr/bin\\x00\\x00'",
    "        return raw",
    "    def sysctl(self, mib, miblen, oldp, oldlenp, newp, newlen):",
    "        if mib[1] == 14:",
    "            pid = mib[3]",
    "            data = self._kinfo_for(pid)",
    "            if data is None:",
    "                self._errno = errno.ESRCH",
    "                return -1",
    "            oldp.raw = data",
    "            oldlenp._obj.value = len(data)",
    "            return 0",
    "        if mib[1] == 49:",
    "            pid = mib[2]",
    "            data = self._env_for(pid)",
    "            if data is None:",
    "                self._errno = errno.ESRCH",
    "                return -1",
    "            if oldp is None:",
    "                oldlenp._obj.value = len(data)",
    "                return 0",
    "            oldp.raw = data.ljust(len(oldp.raw), b'\\x00')",
    "            oldlenp._obj.value = len(data)",
    "            return 0",
    "        self._errno = errno.EINVAL",
    "        return -1",
    extraBody,
    "_fake_libc = _FakeLibc()",
  ].join("\n");
}

function prepareShopSnapshot(dataDir: string, runId: string) {
  const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures", "TRUSTED.lock"), "utf8")) as {
    entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
  const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
  const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
  mkdirSync(snapParent, { recursive: true, mode: 0o700 });
  const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
  expect(snap.ok && snap.dir).toBeTruthy();
  const boundCopy = join(snapParent, "copy");
  chmodSync(snap.dir!, 0o700);
  renameSync(snap.dir!, boundCopy);
  chmodSync(boundCopy, 0o500);
  writeFileSync(
    join(snapParent, ".cimedic-snapshot.json"),
    JSON.stringify({ run_id: runId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
    { mode: 0o600 },
  );
  return { shopEntry, scEntry, snapParent, boundCopy };
}

describe("R9-03 fail-closed Seatbelt custody completeness, handoff safety, and .scope retirement order", () => {
  it("A1 C2 / A2 #3: Darwin scanners fail closed on 0-byte/truncated proc_listpids, dynamically re-grow, fail closed on unattributable (1,1) PIDs, and catch in-scan handoff races", () => {
    if (platform() !== "darwin") return;

    // 1. Zero-byte proc_listpids fill -> MUST return UNVERIFIED (exit 2), NEVER OK:!
    const zeroScenario = makeFakeLibcBase(
      [
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 40",
        "        return 0",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        return 0",
      ].join("\n"),
    );
    const resZeroCustody = runDarwinPyScannerWithFakeLibc(DARWIN_SEATBELT_CUSTODY_SCANNER_PY, zeroScenario, [
      "pre_r9_03_zero",
      "999999",
      "1700000000.0",
    ]);
    expect(resZeroCustody.status, resZeroCustody.stderr).toBe(2);
    expect(resZeroCustody.stdout).toContain("UNVERIFIED:proc_listpids_zero");

    const resZeroEnv = runDarwinPyScannerWithFakeLibc(DARWIN_PROCARGS2_SCANNER_PY, zeroScenario, [
      "pre_r9_03_zero",
      "999999",
    ]);
    expect(resZeroEnv.status, resZeroEnv.stderr).toBe(2);
    expect(resZeroEnv.stdout).toContain("UNVERIFIED:proc_listpids_zero");

    // 2. Truncated proc_listpids buffer on attempt 1 -> dynamically re-grows & catches matching PID on attempt 2!
    const regrowScenario = makeFakeLibcBase(
      [
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 40",
        "        self.list_calls += 1",
        "        cap = bufsize // 4",
        "        if self.list_calls == 1:",
        "            # Fill entire initial buffer (truncated!)",
        "            for i in range(cap): buf[i] = 2000 + i",
        "            return cap * 4",
        "        # After re-grow, return 3 PIDs including matching PID 42424 well under capacity",
        "        pids = [2001, 2002, 42424]",
        "        for i, p in enumerate(pids): buf[i] = p",
        "        return len(pids) * 4",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        name = rest[-1]",
        "        if pid == 42424 and name == b'com.cimedic.custody.pre_r9_03_regrow': return 1",
        "        return 0",
      ].join("\n"),
    );
    const resRegrow = runDarwinPyScannerWithFakeLibc(DARWIN_SEATBELT_CUSTODY_SCANNER_PY, regrowScenario, [
      "pre_r9_03_regrow",
      "999999",
      "1700000000.0",
    ]);
    expect(resRegrow.status, resRegrow.stderr).toBe(0);
    expect(resRegrow.stdout.trim()).toContain("42424@");

    // 3. Persistently truncated proc_listpids across all retries -> MUST fail closed UNVERIFIED!
    const alwaysTruncScenario = makeFakeLibcBase(
      [
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 40",
        "        cap = bufsize // 4",
        "        for i in range(cap): buf[i] = 3000 + (i % 100)",
        "        return cap * 4",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        return 0",
      ].join("\n"),
    );
    const resTrunc = runDarwinPyScannerWithFakeLibc(DARWIN_SEATBELT_CUSTODY_SCANNER_PY, alwaysTruncScenario, [
      "pre_r9_03_trunc",
      "999999",
      "1700000000.0",
    ]);
    expect(resTrunc.status, resTrunc.stderr).toBe(2);
    expect(resTrunc.stdout).toContain("UNVERIFIED:proc_listpids_truncated");

    // 4. Unattributable PID (both run tag AND __control__ denied: rc==1 && rc_ctrl==1) started at/after minStartTime -> UNVERIFIED!
    const unattribScenario = makeFakeLibcBase(
      [
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 16",
        "        buf[0] = 55555",
        "        return 4",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        if pid == 55555: return 1",
        "        return 0",
      ].join("\n"),
    );
    const resUnattrib = runDarwinPyScannerWithFakeLibc(DARWIN_SEATBELT_CUSTODY_SCANNER_PY, unattribScenario, [
      "pre_r9_03_unattrib",
      "999999",
      "1700000000.0",
    ]);
    expect(resUnattrib.status, resUnattrib.stderr).toBe(2);
    expect(resUnattrib.stdout).toContain("UNVERIFIED:unattributable_seatbelt_pid:55555");

    // 5. In-scanner PID handoff race: pass 1 lists [60001]; during inspection 60001 is gone (exited after forking 60002);
    //    post-scan snapshot sees newly appeared [60002] (matching custody!) -> automatic re-scan MUST catch 60002!
    const handoffScenario = makeFakeLibcBase(
      [
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 16",
        "        self.list_calls += 1",
        "        if self.list_calls == 1:",
        "            buf[0] = 60001",
        "            return 4",
        "        buf[0] = 60002",
        "        return 4",
        "    def _kinfo_for(self, pid):",
        "        if pid == 60001: return _make_kinfo(1700000100, 1, p_stat=5)",
        "        return _make_kinfo(1700000101, 1)",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        name = rest[-1]",
        "        if pid == 60002 and name == b'com.cimedic.custody.pre_r9_03_handoff': return 1",
        "        return 0",
      ].join("\n"),
    );
    const resHandoff = runDarwinPyScannerWithFakeLibc(DARWIN_SEATBELT_CUSTODY_SCANNER_PY, handoffScenario, [
      "pre_r9_03_handoff",
      "999999",
      "1700000000.0",
    ]);
    expect(resHandoff.status, resHandoff.stderr).toBe(0);
    expect(resHandoff.stdout.trim()).toContain("60002@");

    // 6. Positive Seatbelt attribution control helper must exist and fail closed when control does not match confined child
    const verifyControl = (intake as Record<string, unknown>)["verifySeatbeltPositiveAttributionControl"] as
      | ((opts: {
          readonly runId: string;
          readonly confinedPid: number;
          readonly scanFn?: (runId: string) => DescendantScanResult;
          readonly verifyFn?: (pid: number, runId: string) => "match" | "mismatch" | "gone" | "unverified";
        }) => boolean)
      | undefined;
    expect(typeof verifyControl, "verifySeatbeltPositiveAttributionControl must be exported").toBe("function");
    expect(
      verifyControl!({
        runId: "pre_r9_03_ctrl",
        confinedPid: 77777,
        scanFn: () => ({ status: "confirmed_empty" }),
        verifyFn: () => "mismatch",
      }),
    ).toBe(false);
    expect(
      verifyControl!({
        runId: "pre_r9_03_ctrl",
        confinedPid: 77777,
        scanFn: () => ({ status: "alive_found", pids: [77777] }),
        verifyFn: (pid) => (pid === 77777 ? "match" : "mismatch"),
      }),
    ).toBe(true);

    // 7. Live host positive real-Seatbelt check when nested sandbox-exec is permitted
    const canRealSb =
      spawnSync(
        "/usr/bin/sandbox-exec",
        ["-p", '(version 1)(allow default)(deny mach-lookup (global-name "com.cimedic.custody.probe"))', "/usr/bin/true"],
        { encoding: "utf8" },
      ).status === 0;
    if (canRealSb) {
      const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-03-realsb-"));
      try {
        const probeRunId = "pre_r9_03_real_ctrl";
        const prof = buildSeatbeltProfile(tmp, probeRunId);
        const startTok = defaultGetProcessStartTime(process.pid);
        const child = spawnSync(
          NODE_BIN,
          [
            "-e",
            `
            const { spawn } = require("node:child_process");
            const c = spawn("/usr/bin/sandbox-exec", ["-p", ${JSON.stringify(prof)}, "/bin/sleep", "15"], { stdio: "ignore" });
            c.unref();
            process.stdout.write(String(c.pid));
            `,
          ],
          { encoding: "utf8" },
        );
        const childPid = Number(child.stdout.trim());
        try {
          const liveFound = defaultScanSeatbeltCustodyDescendants(probeRunId, {
            ...(startTok ? { minStartTime: startTok } : {}),
          } as Record<string, unknown>);
          expect(
            liveFound.status === "alive_found" ||
              (liveFound.status === "unverified" && liveFound.reason.includes("unattributable_seatbelt_pid")),
            `live Darwin sandbox_check scan unexpected result: ${JSON.stringify(liveFound)}`,
          ).toBe(true);
          if (liveFound.status === "alive_found") {
            expect(liveFound.pids).toContain(childPid);
          }
          expect(defaultVerifySeatbeltCustody(childPid, probeRunId)).toBe("match");
          expect(defaultVerifySeatbeltCustody(process.pid, probeRunId)).toBe("mismatch");
        } finally {
          if (childPid > 1) {
            try {
              process.kill(childPid, "SIGKILL");
            } catch {
              // ignore
            }
          }
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 20_000);

  it("A2 #3: supervisor 2-sweep quiescent confirmation catches descendant handoff across normal exit, timeout, cancel, and startup recovery", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-03-handoff-sweeps-"));
    try {
      // (a) Normal exit: Sweep 1 returns confirmed_empty (stale snapshot), Sweep 2 reveals handed-off PID 88101!
      const dataDirA = join(tmp, "data-a");
      const runIdA = "pre_r9_03_handoff_normal";
      const { shopEntry: shopA, scEntry: scA, snapParent: snapA, boundCopy: copyA } = prepareShopSnapshot(dataDirA, runIdA);
      let scanCountA = 0;
      let killedA = false;
      const killedPidsA: number[] = [];

      const runnerA = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "seatbelt" }),
        confinementWrapper: (_scratch, innerArgv) => ({ command: innerArgv[0]!, args: innerArgv.slice(1) }),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          signalDescendant: (pid, sig) => {
            if (sig === "SIGKILL" && pid === 88101) {
              killedPidsA.push(pid);
              killedA = true;
              return;
            }
            process.kill(pid, sig);
          },
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          verifyDescendantIdentity: () => "gone" as const,
          scanSeatbeltCustodyDescendants: (): DescendantScanResult => {
            scanCountA += 1;
            if (scanCountA === 1) return { status: "confirmed_empty" };
            if (!killedA) return { status: "alive_found", pids: [88101], pidStartTimes: { 88101: "1700000100.1" } };
            return { status: "confirmed_empty" };
          },
          verifySeatbeltCustody: (pid) => (pid === 88101 ? (killedA ? "gone" : "match") : "mismatch"),
          maxWaitMs: 2_000,
          pollMs: 15,
        },
      }).port;

      const argvA = [NODE_BIN, "-e", "process.exit(1);"];
      const resA = await runnerA.run({
        snapshotDir: copyA,
        snapshotParent: snapA,
        precheckRunId: runIdA,
        argv: argvA,
        expectedArgvSha256: requestHash(argvA),
        expectedBaseTree: scA.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopA,
        timeoutMs: 10_000,
        dataDir: dataDirA,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
      });
      expect(resA.status, `resA=${JSON.stringify(resA)}`).toBe("exited");
      expect(scanCountA, "must perform >=2 consecutive clean sweeps, catching sweep-2 handoff").toBeGreaterThanOrEqual(4);
      expect(killedPidsA).toContain(88101);

      // (b) Timeout & (c) Signal abort: Sweep 1 returns confirmed_empty, Sweep 2 reveals unkillable handed-off PID -> MUST return cleanup_unconfirmed!
      for (const mode of ["timeout", "cancel"] as const) {
        const dataDirM = join(tmp, `data-${mode}`);
        const runIdM = `pre_r9_03_handoff_${mode}`;
        const { shopEntry, scEntry, snapParent, boundCopy } = prepareShopSnapshot(dataDirM, runIdM);
        let scansM = 0;
        const ac = new AbortController();
        const runnerM = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: mode === "timeout" ? 250 : 10_000,
          confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "seatbelt" }),
          confinementWrapper: (_scratch, innerArgv) => ({ command: innerArgv[0]!, args: innerArgv.slice(1) }),
          processGroupOps: {
            signalGroup: (pgid, sig) => process.kill(-pgid, sig),
            signalLeader: (pid, sig) => process.kill(pid, sig),
            signalDescendant: (pid, sig) => {
              if (pid === 88102) return; // Refuse to die -> tests fail-closed!
              process.kill(pid, sig);
            },
            scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
            verifyDescendantIdentity: () => "gone" as const,
            scanSeatbeltCustodyDescendants: (): DescendantScanResult => {
              scansM += 1;
              if (scansM === 1) return { status: "confirmed_empty" };
              return { status: "alive_found", pids: [88102], pidStartTimes: { 88102: "1700000100.1" } };
            },
            verifySeatbeltCustody: (pid) => (pid === 88102 ? "match" : "mismatch"),
            maxWaitMs: 2_000,
            pollMs: 15,
          },
        }).port;

        const argvM = [NODE_BIN, "-e", "setTimeout(() => process.exit(0), 8000);"];
        const p = runnerM.run({
          snapshotDir: boundCopy,
          snapshotParent: snapParent,
          precheckRunId: runIdM,
          argv: argvM,
          expectedArgvSha256: requestHash(argvM),
          expectedBaseTree: scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: shopEntry,
          timeoutMs: mode === "timeout" ? 250 : 10_000,
          dataDir: dataDirM,
          signal: ac.signal,
          env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
        });
        if (mode === "cancel") {
          setTimeout(() => ac.abort(), 200);
        }
        const resM = await p;
        expect(resM.status, `mode=${mode} res=${JSON.stringify(resM)}`).toBe("cleanup_unconfirmed");
        expect(scansM).toBeGreaterThanOrEqual(2);
      }

      // (d) Startup recovery (`reconcilePendingPrecheckCleanups`): Sweep 1 empty, Sweep 2 reveals handed-off PID -> catches & reaps!
      const dataDirR = join(tmp, "data-recovery");
      const runIdR = "pre_r9_03_handoff_recovery";
      const { snapParent: snapR } = prepareShopSnapshot(dataDirR, runIdR);
      const activeDirR = join(dataDirR, "cli", "active-precheck");
      mkdirSync(activeDirR, { recursive: true, mode: 0o700 });
      writeFileSync(join(activeDirR, `${runIdR}.scope`), "scope\n", { mode: 0o600 });
      writeFileSync(
        join(activeDirR, `${runIdR}.json`),
        JSON.stringify({
          run_id: runIdR,
          pgid: 999991,
          launcher_pid: 999991,
          launcher_start_time: "1700000000.1",
          supervisor_pid: 999992,
          supervisor_start_time: "1700000000.1",
          snapshot_parent: snapR,
          confinement_kind: "seatbelt",
          custody_tag: buildSeatbeltCustodyTag(runIdR),
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      let recScans = 0;
      let recKilled = false;
      const recRes = await reconcilePendingPrecheckCleanups(dataDirR, {
        signalGroup: () => {
          const e = new Error("ESRCH") as Error & { code: string };
          e.code = "ESRCH";
          throw e;
        },
        signalLeader: () => {
          const e = new Error("ESRCH") as Error & { code: string };
          e.code = "ESRCH";
          throw e;
        },
        signalDescendant: (pid, sig) => {
          if (sig === "SIGKILL" && pid === 88103) recKilled = true;
        },
        scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
        scanSeatbeltCustodyDescendants: (): DescendantScanResult => {
          recScans += 1;
          if (recScans === 1) return { status: "confirmed_empty" };
          if (!recKilled) return { status: "alive_found", pids: [88103], pidStartTimes: { 88103: "1700000100.1" } };
          return { status: "confirmed_empty" };
        },
        verifySeatbeltCustody: (pid) => (pid === 88103 ? (recKilled ? "gone" : "match") : "mismatch"),
        maxWaitMs: 2_000,
        pollMs: 15,
      });
      expect(recRes.ok, `recRes=${JSON.stringify(recRes)}`).toBe(true);
      expect(recKilled).toBe(true);
      expect(recScans).toBeGreaterThanOrEqual(4);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("A2 #4: normal stop and startup recovery retire active-precheck / pending-cleanup records BEFORE unlinking .scope, keeping unlink errors cleanly retryable", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r9-03-scope-order-"));
    try {
      // 1. Normal stop sequencing proof: at the exact instant active-precheck/<runId>.json is unlinked,
      //    <runId>.scope MUST STILL EXIST on disk!
      const dataDir1 = join(tmp, "data-order");
      const runId1 = "pre_r9_03_order_ok";
      const { shopEntry: shop1, scEntry: sc1, snapParent: snap1, boundCopy: copy1 } = prepareShopSnapshot(dataDir1, runId1);
      const scopePath1 = join(dataDir1, "cli", "active-precheck", `${runId1}.scope`);
      const activePath1 = join(dataDir1, "cli", "active-precheck", `${runId1}.json`);
      let scopeExistedWhenActiveRecordUnlinked: boolean | null = null;

      const runner1 = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          unlinkRecord: (p: string) => {
            if (p === activePath1) {
              scopeExistedWhenActiveRecordUnlinked = existsSync(scopePath1);
            }
            unlinkSync(p);
          },
        } as Record<string, unknown>,
      }).port;

      const argv1 = [NODE_BIN, "-e", "process.exit(1);"];
      const res1 = await runner1.run({
        snapshotDir: copy1,
        snapshotParent: snap1,
        precheckRunId: runId1,
        argv: argv1,
        expectedArgvSha256: requestHash(argv1),
        expectedBaseTree: sc1.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shop1,
        timeoutMs: 10_000,
        dataDir: dataDir1,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
      });
      expect(res1.status, `res1=${JSON.stringify(res1)}`).toBe("exited");
      expect(
        scopeExistedWhenActiveRecordUnlinked,
        ".scope MUST still exist when active-precheck record is retired so crash before record delete never deadlocks",
      ).toBe(true);
      expect(existsSync(activePath1)).toBe(false);
      expect(existsSync(scopePath1)).toBe(false);

      // 2. Normal stop unlink failure on active-precheck record -> MUST keep .scope intact, return cleanup_unconfirmed,
      //    and allow next startup reconcilePendingPrecheckCleanups to succeed cleanly!
      const dataDir2 = join(tmp, "data-stop-err");
      const runId2 = "pre_r9_03_stop_unlink_err";
      const { shopEntry: shop2, scEntry: sc2, snapParent: snap2, boundCopy: copy2 } = prepareShopSnapshot(dataDir2, runId2);
      const scopePath2 = join(dataDir2, "cli", "active-precheck", `${runId2}.scope`);
      const activePath2 = join(dataDir2, "cli", "active-precheck", `${runId2}.json`);

      const runner2 = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGKILL" | 0) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          unlinkRecord: (p: string) => {
            if (p === activePath2) {
              const e = new Error("EIO simulated active-precheck unlink failure") as Error & { code: string };
              e.code = "EIO";
              throw e;
            }
            unlinkSync(p);
          },
        } as Record<string, unknown>,
      }).port;

      const res2 = await runner2.run({
        snapshotDir: copy2,
        snapshotParent: snap2,
        precheckRunId: runId2,
        argv: argv1,
        expectedArgvSha256: requestHash(argv1),
        expectedBaseTree: sc2.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shop2,
        timeoutMs: 10_000,
        dataDir: dataDir2,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
      });
      expect(res2.status, `res2=${JSON.stringify(res2)}`).toBe("cleanup_unconfirmed");
      expect(existsSync(activePath2), "failed-to-unlink active record stays on disk").toBe(true);
      expect(existsSync(scopePath2), ".scope MUST remain intact when active record deletion fails").toBe(true);

      // Now retry via startup recovery without the transient I/O error -> MUST recover cleanly (no permanent deadlock)!
      const retry2 = await reconcilePendingPrecheckCleanups(dataDir2, {
        scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" }),
        scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
        maxWaitMs: 2_000,
        pollMs: 15,
      });
      expect(retry2.ok, `retry2=${JSON.stringify(retry2)}`).toBe(true);
      expect(retry2.recovered).toContain(runId2);
      expect(existsSync(activePath2)).toBe(false);
      expect(existsSync(scopePath2)).toBe(false);

      // 3. Startup recovery record unlink failure -> MUST keep .scope & .lock intact and NOT report recovered;
      //    subsequent retry after transient error clears MUST recover cleanly!
      const dataDir3 = join(tmp, "data-rec-err");
      const runId3 = "pre_r9_03_rec_unlink_err";
      const { snapParent: snap3 } = prepareShopSnapshot(dataDir3, runId3);
      const activeDir3 = join(dataDir3, "cli", "active-precheck");
      mkdirSync(activeDir3, { recursive: true, mode: 0o700 });
      const scopePath3 = join(activeDir3, `${runId3}.scope`);
      const activePath3 = join(activeDir3, `${runId3}.json`);
      const lockPath3 = join(activeDir3, `${runId3}.lock`);
      writeFileSync(scopePath3, "scope\n", { mode: 0o600 });
      writeFileSync(lockPath3, "lock\n", { mode: 0o600 });
      writeFileSync(
        activePath3,
        JSON.stringify({
          run_id: runId3,
          pgid: 999993,
          launcher_pid: 999993,
          launcher_start_time: "1700000000.1",
          supervisor_pid: 999994,
          supervisor_start_time: "1700000000.1",
          snapshot_parent: snap3,
          confinement_kind: "custom",
          custody_tag: null,
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      const firstRec = await reconcilePendingPrecheckCleanups(dataDir3, {
        signalGroup: () => {
          const e = new Error("ESRCH") as Error & { code: string };
          e.code = "ESRCH";
          throw e;
        },
        signalLeader: () => {
          const e = new Error("ESRCH") as Error & { code: string };
          e.code = "ESRCH";
          throw e;
        },
        scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
        unlinkRecord: () => {
          const e = new Error("EACCES simulated record unlink failure") as Error & { code: string };
          e.code = "EACCES";
          throw e;
        },
        maxWaitMs: 2_000,
        pollMs: 15,
      } as Record<string, unknown>);
      expect(firstRec.ok).toBe(false);
      expect(firstRec.recovered).not.toContain(runId3);
      expect(firstRec.blocked.some((b) => b.reason.includes("record_unlink_failed"))).toBe(true);
      expect(existsSync(activePath3)).toBe(true);
      expect(existsSync(scopePath3), ".scope MUST remain intact after record unlink failure in recovery").toBe(true);
      expect(existsSync(lockPath3), ".lock MUST remain intact after record unlink failure in recovery").toBe(true);

      // Subsequent retry once transient I/O error clears -> MUST succeed cleanly!
      const secondRec = await reconcilePendingPrecheckCleanups(dataDir3, {
        signalGroup: () => {
          const e = new Error("ESRCH") as Error & { code: string };
          e.code = "ESRCH";
          throw e;
        },
        signalLeader: () => {
          const e = new Error("ESRCH") as Error & { code: string };
          e.code = "ESRCH";
          throw e;
        },
        scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
        maxWaitMs: 2_000,
        pollMs: 15,
      });
      expect(secondRec.ok, `secondRec=${JSON.stringify(secondRec)}`).toBe(true);
      expect(secondRec.recovered).toContain(runId3);
      expect(existsSync(activePath3)).toBe(false);
      expect(existsSync(scopePath3)).toBe(false);
      expect(existsSync(lockPath3)).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 25_000);

  it("A1 C2: macOS KERN_PROCARGS2 scanner retries transient EIO (errno 5) for exiting PIDs while still failing closed on persistent live EIO", async () => {
    if (platform() !== "darwin") return;

    // 1. Transient EIO (errno 5) while an unrelated PID is tearing down vm_map, then gone (ESRCH) -> confirmed_empty!
    const transientEioScenario = makeFakeLibcBase(
      [
        "    def _kinfo_for(self, pid):",
        "        calls = getattr(self, 'eio_calls', 0)",
        "        if pid == 74883 and calls >= 2: return None",
        "        return _make_kinfo(1700000100, 500)",
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 16",
        "        if getattr(self, 'eio_calls', 0) == 0:",
        "            buf[0] = 74883",
        "            return 4",
        "        buf[0] = 1",
        "        return 4",
        "    def sysctl(self, mib, miblen, oldp, oldlenp, newp, newlen):",
        "        if mib[1] == 14:",
        "            data = self._kinfo_for(mib[3])",
        "            if data is None:",
        "                self._errno = errno.ESRCH",
        "                return -1",
        "            oldp.raw = data",
        "            oldlenp._obj.value = len(data)",
        "            return 0",
        "        if mib[1] == 49 and mib[2] == 74883:",
        "            self.eio_calls = getattr(self, 'eio_calls', 0) + 1",
        "            self._errno = errno.EIO",
        "            return -1",
        "        self._errno = errno.EINVAL",
        "        return -1",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        return 0",
      ].join("\n"),
    );
    const resTransient = runDarwinPyScannerWithFakeLibc(DARWIN_PROCARGS2_SCANNER_PY, transientEioScenario, [
      "pre_r9_03_eio_ok",
      "999999",
    ]);
    expect(resTransient.status, `stdout=${resTransient.stdout} stderr=${resTransient.stderr}`).toBe(0);
    expect(resTransient.stdout.trim()).toBe("OK:");

    // 2. Persistent EIO on a STILL-ALIVE PID across all retries -> MUST still fail closed UNVERIFIED:sysctl_failed!
    const persistentEioScenario = makeFakeLibcBase(
      [
        "    def proc_listpids(self, typ, typeinfo, buf, bufsize):",
        "        if buf is None: return 16",
        "        buf[0] = 74884",
        "        return 4",
        "    def sysctl(self, mib, miblen, oldp, oldlenp, newp, newlen):",
        "        if mib[1] == 14:",
        "            data = self._kinfo_for(mib[3])",
        "            oldp.raw = data",
        "            oldlenp._obj.value = len(data)",
        "            return 0",
        "        if mib[1] == 49 and mib[2] == 74884:",
        "            self._errno = errno.EIO",
        "            return -1",
        "        self._errno = errno.EINVAL",
        "        return -1",
        "    def _sandbox_check(self, pid, op, flags, *rest):",
        "        return 0",
      ].join("\n"),
    );
    const resPersist = runDarwinPyScannerWithFakeLibc(DARWIN_PROCARGS2_SCANNER_PY, persistentEioScenario, [
      "pre_r9_03_eio_fail",
      "999999",
    ]);
    expect(resPersist.status, `stdout=${resPersist.stdout} stderr=${resPersist.stderr}`).toBe(2);
    expect(resPersist.stdout).toContain("UNVERIFIED:sysctl_failed:74884:5");
  }, 15_000);

  it("A1 C2: Seatbelt custody scan forwards exact launcherStartTime and preSpawnStartFloor (when launcher exits before kinfo) cleanly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cimedic-r9-03-wrapfail-"));
    try {
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      rmSync(join(wc.path, ".git"), { recursive: true, force: true });
      const argv = ["cimedic-nonexistent-binary-999999"];

      // Case A: getProcessStartTime returns exact launcherStartTime -> forwarded verbatim in opts.minStartTime
      const seenA: Array<string | undefined> = [];
      const runnerA = CommandRunnerFactory.create("host", {
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "seatbelt" }),
        confinementWrapper: (_scratch, innerArgv) => ({ command: innerArgv[0]!, args: innerArgv.slice(1) }),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          getProcessStartTime: () => "1700000123.456789",
          scanSeatbeltCustodyDescendants: ((_runId: string, scanOpts?: { readonly minStartTime?: string }) => {
            seenA.push(scanOpts?.minStartTime);
            return { status: "confirmed_empty" };
          }) as (runId: string) => DescendantScanResult,
        },
      }).port;
      const resA = await runnerA.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
      });
      expect(["spawn_failed", "isolation_unavailable"], `resA=${JSON.stringify(resA)}`).toContain(resA.status);
      expect(seenA.length).toBeGreaterThanOrEqual(2);
      expect(seenA.every((tok) => tok === "1700000123.456789"), `seenA=${JSON.stringify(seenA)}`).toBe(true);

      // Case B: getProcessStartTime returns null (fast exit) -> preSpawnStartFloor token forwarded (never undefined!)
      const seenB: Array<string | undefined> = [];
      const runnerB = CommandRunnerFactory.create("host", {
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "seatbelt" }),
        confinementWrapper: (_scratch, innerArgv) => ({ command: innerArgv[0]!, args: innerArgv.slice(1) }),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          getProcessStartTime: () => null,
          scanSeatbeltCustodyDescendants: ((_runId: string, scanOpts?: { readonly minStartTime?: string }) => {
            seenB.push(scanOpts?.minStartTime);
            return { status: "confirmed_empty" };
          }) as (runId: string) => DescendantScanResult,
        },
      }).port;
      const resB = await runnerB.run({
        snapshotDir: wc.path,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: wc.base_tree,
        scenarioId: "off-by-one",
        timeoutMs: 10_000,
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", LANG: "C" },
      });
      expect(["spawn_failed", "isolation_unavailable"], `resB=${JSON.stringify(resB)}`).toContain(resB.status);
      expect(seenB.length).toBeGreaterThanOrEqual(2);
      expect(seenB.every((tok) => typeof tok === "string" && /^\d+\.0$/.test(tok)), `seenB=${JSON.stringify(seenB)}`).toBe(
        true,
      );
    } finally {
      removeReadOnlyTree(dataDir);
    }
  }, 15_000);
});
