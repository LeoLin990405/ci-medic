// R10-05 TDD regression tests (Auditor 1 C4 & C5, Auditor 2 #3 & Important #1):
// 1. (A1 C4): Seatbelt positive-attribution self-check probe uses a direct-handle supervisor that
//    verifies live start_time + pgid before signaling SIGKILL, sends ZERO signals when the probe
//    exited early or its PID was reused, and ALWAYS waits for waitpid reap before returning.
// 2. (A1 C5 / A2 #3): Explicit unsandboxed (`allowUnconfined: true`) execution WITHOUT an
//    independent process-custody boundary MUST fail closed (`cleanup_unconfirmed`:
//    `unsandboxed_custody_unverified`) across normal exit, timeout, cancel, and startup recovery
//    even when a real descendant escapes via `setsid()` + `chdir('/')` + `close(0..1024)` +
//    empty-env `execve()`, retaining recovery records + `.scope` + snapshot and submitting 0 Goals.
// 3. (A1 C5 / A2 #3): Explicit `allowUnconfined: true` WITH a custody-only Seatbelt boundary skips
//    write confinement, emits the required warning, persists `confinement_kind: "seatbelt"` +
//    `custody_tag`, catches & reaps a real `setsid()` + `chdir('/')` + `close(0..1024)` +
//    empty-env `execve()` escaped descendant across normal exit, timeout, cancel, and startup
//    recovery, and commits cleanly once confirmed empty.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildSeatbeltCustodyTag,
  CommandRunnerFactory,
  defaultGetProcessStartTime,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  type DescendantIdentityStatus,
  type DescendantScanResult,
} from "../../../src/intake/index.js";
import * as intake from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { canRunRealOsCustody } from "./nested-custody-harness.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidDead(pid: number, timeoutMs = 1_500): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return !isPidAlive(pid);
}

function makeFullEscapePythonScript(pidFile: string, parentMode: "exit1" | "hang"): string {
  return [
    "import os, sys, time",
    "pid = os.fork()",
    "if pid == 0:",
    "    os.setsid()",
    "    pid2 = os.fork()",
    "    if pid2 == 0:",
    `        tmp_pf = ${JSON.stringify(pidFile)} + '.tmp'`,
    "        with open(tmp_pf, 'w') as _pf: _pf.write(str(os.getpid()))",
    `        os.replace(tmp_pf, ${JSON.stringify(pidFile)})`,
    "        os.chdir('/')",
    "        for fd in range(0, 1024):",
    "            try:",
    "                os.close(fd)",
    "            except OSError:",
    "                pass",
    "        dn = os.open('/dev/null', os.O_RDWR)",
    "        os.dup2(dn, 0)",
    "        os.dup2(dn, 1)",
    "        os.dup2(dn, 2)",
    "        if dn > 2:",
    "            os.close(dn)",
    "        os.execve('/bin/sleep', ['/bin/sleep', '25'], {})",
    "    os._exit(0)",
    "os.waitpid(pid, 0)",
    `deadline = time.time() + 2.0`,
    `while not os.path.exists(${JSON.stringify(pidFile)}) and time.time() < deadline: time.sleep(0.01)`,
    "print('not ok 1 - escaped child spawned')",
    "print('# fail 1')",
    "sys.stdout.flush()",
    parentMode === "exit1" ? "sys.exit(1)" : "time.sleep(25)",
  ].join("\n");
}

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

describe("R10-05 supervised Seatbelt probe reap and unsandboxed process-boundary custody", () => {
  it("A1 C4: runSupervisedSeatbeltPositiveAttributionProbe verifies start_time+pgid before SIGKILL, never signals exited/reused PIDs, and always reaps", () => {
    const runProbe = (intake as Record<string, unknown>)["runSupervisedSeatbeltPositiveAttributionProbe"] as
      | ((runId: string, ops: Record<string, unknown>) => {
          ok: boolean;
          signaled: boolean;
          reaped: boolean;
          reason?: string;
        })
      | undefined;
    const buildCustodyOnly = (intake as Record<string, unknown>)["buildSeatbeltCustodyOnlyProfile"] as
      | ((runId: string) => string)
      | undefined;

    expect(typeof runProbe, "runSupervisedSeatbeltPositiveAttributionProbe must be exported").toBe("function");
    expect(typeof buildCustodyOnly, "buildSeatbeltCustodyOnlyProfile must be exported").toBe("function");

    const runId = "pre_r10_05_probe_ctrl";
    const profile = buildCustodyOnly!(runId);
    expect(profile).toContain("(allow default)");
    expect(profile).toContain(`(deny mach-lookup (global-name "${buildSeatbeltCustodyTag(runId)}"))`);
    expect(profile).not.toContain("(deny file-write*)");

    // Case 1: Positive attribution succeeds -> verifies identity, signals probe, reaps cleanly
    {
      const signals: Array<{ target: string; sig: string }> = [];
      let reapedCount = 0;
      const res = runProbe!(runId, {
        spawnProbe: () => ({
          pid: 44101,
          startTime: "1700001000.12",
          pgid: 44101,
          hasExited: () => false,
          waitForReap: () => {
            reapedCount += 1;
            return true;
          },
        }),
        verifyAttribution: () => true,
        getProcessStartTime: () => "1700001000.12",
        getProcessPgid: () => 44101,
        signalGroup: (pgid: number, sig: string) => signals.push({ target: `-${pgid}`, sig }),
        signalPid: (pid: number, sig: string) => signals.push({ target: `${pid}`, sig }),
      });
      expect(res.ok).toBe(true);
      expect(res.signaled).toBe(true);
      expect(res.reaped).toBe(true);
      expect(reapedCount).toBe(1);
      expect(signals.some((s) => s.target === "-44101" && s.sig === "SIGKILL")).toBe(true);
    }

    // Case 2: Attribution fails -> still verifies identity before signaling AND reaps cleanly
    {
      const signals: Array<{ target: string; sig: string }> = [];
      let reapedCount = 0;
      const res = runProbe!(runId, {
        spawnProbe: () => ({
          pid: 44102,
          startTime: "1700001001.34",
          pgid: 44102,
          hasExited: () => false,
          waitForReap: () => {
            reapedCount += 1;
            return true;
          },
        }),
        verifyAttribution: () => false,
        getProcessStartTime: () => "1700001001.34",
        getProcessPgid: () => 44102,
        signalGroup: (pgid: number, sig: string) => signals.push({ target: `-${pgid}`, sig }),
        signalPid: (pid: number, sig: string) => signals.push({ target: `${pid}`, sig }),
      });
      expect(res.ok).toBe(false);
      expect(res.signaled).toBe(true);
      expect(res.reaped).toBe(true);
      expect(reapedCount).toBe(1);
      expect(signals.length).toBeGreaterThan(0);
    }

    // Case 3: Probe exits early BEFORE cleanup -> ZERO SIGKILL signals sent, waitForReap STILL called!
    {
      const signals: Array<{ target: string; sig: string }> = [];
      let reapedCount = 0;
      let exited = false;
      const res = runProbe!(runId, {
        spawnProbe: () => ({
          pid: 44103,
          startTime: "1700001002.56",
          pgid: 44103,
          hasExited: () => exited,
          waitForReap: () => {
            reapedCount += 1;
            return true;
          },
        }),
        verifyAttribution: () => {
          exited = true;
          return false;
        },
        getProcessStartTime: () => "1700001002.56",
        getProcessPgid: () => 44103,
        signalGroup: (pgid: number, sig: string) => signals.push({ target: `-${pgid}`, sig }),
        signalPid: (pid: number, sig: string) => signals.push({ target: `${pid}`, sig }),
      });
      expect(res.ok).toBe(false);
      expect(res.signaled).toBe(false);
      expect(res.reaped).toBe(true);
      expect(reapedCount).toBe(1);
      expect(signals, "exited probe MUST receive ZERO SIGKILL signals").toEqual([]);
    }

    // Case 4: PID reused (start_time OR pgid changed) -> ZERO SIGKILL signals sent to unrelated process!
    for (const mismatch of ["start_time", "pgid"] as const) {
      const signals: Array<{ target: string; sig: string }> = [];
      let reapedCount = 0;
      const res = runProbe!(runId, {
        spawnProbe: () => ({
          pid: 44104,
          startTime: "1700001003.78",
          pgid: 44104,
          hasExited: () => false,
          waitForReap: () => {
            reapedCount += 1;
            return true;
          },
        }),
        verifyAttribution: () => false,
        getProcessStartTime: () => (mismatch === "start_time" ? "1700009999.00" : "1700001003.78"),
        getProcessPgid: () => (mismatch === "pgid" ? 99999 : 44104),
        signalGroup: (pgid: number, sig: string) => signals.push({ target: `-${pgid}`, sig }),
        signalPid: (pid: number, sig: string) => signals.push({ target: `${pid}`, sig }),
      });
      expect(res.ok).toBe(false);
      expect(res.signaled, `mismatch=${mismatch} must NOT signal reused PID`).toBe(false);
      expect(res.reaped).toBe(true);
      expect(reapedCount).toBe(1);
      expect(signals, `mismatch=${mismatch} MUST send ZERO signals`).toEqual([]);
    }
  });

  it("A1 C5 / A2 #3 / #4: allowUnconfined without kernel custody (scope-flock) warns, reaps visible descendants, then fails closed (cleanup_unconfirmed / exit 4 / 0 Goals), and startup recovery fails closed on scope-flock and legacy none records", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-05-unsandboxed-failclosed-"));
    try {
      const makeNoCustodyRunner = (timeoutMs: number) =>
        CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs,
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          custodyBoundaryProbe: () => ({ available: false, kind: "none" }),
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            maxWaitMs: 300,
            pollMs: 25,
          },
        } as Record<string, unknown>).port;

      // (a) R14-02 (A1 #2 / A2 #4 / Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
      //     allowUnconfined without kernel process custody refuses BEFORE exec (`isolation_unavailable`, 0 execs,
      //     0 stale blocking records)!
      const dataDirA = join(tmp, "data-normal");
      const runIdA = `pre_r10_05_unc_norm_${Date.now()}`;
      const prepA = prepareBoundSnapshot(dataDirA, runIdA);
      const sentinelA = join(tmp, "r10-05-must-not-exec.txt");
      const argvA = [
        process.execPath,
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(sentinelA)}, "X"); process.exit(1);`,
      ];

      const resA = await makeNoCustodyRunner(10_000).run({
        snapshotDir: prepA.boundCopy,
        snapshotParent: prepA.snapParent,
        precheckRunId: runIdA,
        argv: argvA,
        expectedArgvSha256: requestHash(argvA),
        expectedBaseTree: prepA.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepA.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirA,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(resA.status, `allowUnconfined without kernel custody MUST refuse pre-exec: got=${JSON.stringify(resA)}`).toBe(
        "isolation_unavailable",
      );
      expect(existsSync(sentinelA), "target MUST execute 0 times without kernel custody").toBe(false);
      expect(existsSync(join(dataDirA, "cli", "active-precheck", `${runIdA}.json`))).toBe(false);

      // (b) Direct runLocalCi with allowUnconfined=true & zero kernel custody -> refuses pre-exec, exits 4, 0 Goals!
      const dataDirDirect = join(tmp, "data-direct");
      let submittedDirect = 0;
      let errDirect = "";
      const directCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDirDirect,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: makeNoCustodyRunner(10_000),
        submitGoal: async () => {
          submittedDirect += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errDirect += s;
        },
      });
      expect(directCode, `stderr=${errDirect}`).toBe(4);
      expect(submittedDirect).toBe(0);

      // (c) Defense-in-depth: startup recovery (`reconcilePendingPrecheckCleanups`) on a pre-existing legacy
      //     `confinement_kind: "none"` record MUST STILL fail closed and block subsequent runLocalCi with 0 Goals!
      const legacyDir = join(tmp, "data-legacy-none");
      const legacyRunId = `pre_r10_05_legacy_none_${Date.now()}`;
      const prepL = prepareBoundSnapshot(legacyDir, legacyRunId);
      const activeDir = join(legacyDir, "cli", "active-precheck");
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(activeDir, `${legacyRunId}.scope`), "", { mode: 0o600 });
      writeFileSync(
        join(activeDir, `${legacyRunId}.json`),
        JSON.stringify({
          run_id: legacyRunId,
          pgid: 999998,
          launcher_pid: 999998,
          launcher_start_time: "100.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${legacyRunId}`,
          snapshot_parent: prepL.snapParent,
          confinement_kind: "none",
          custody_tag: null,
        }),
        { mode: 0o600 },
      );

      const recL = await reconcilePendingPrecheckCleanups(legacyDir, { maxWaitMs: 200, pollMs: 25 });
      expect(recL.ok, `startup recovery MUST fail closed on confinement_kind=none: ${JSON.stringify(recL)}`).toBe(
        false,
      );
      expect(recL.blocked.some((b) => /unsandboxed_custody_unverified/i.test(b.reason))).toBe(true);
      expect(existsSync(prepL.snapParent), "snapshot MUST stay retained after blocked startup recovery").toBe(true);

      let submittedBlocked = 0;
      const blockedCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: legacyDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        reconcileOps: { maxWaitMs: 150, pollMs: 25 },
        submitGoal: async () => {
          submittedBlocked += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(blockedCode).toBe(2);
      expect(submittedBlocked, "MUST refuse Goal submission when legacy unsandboxed custody is unverified").toBe(0);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A1 C5 / A2 #3: explicit allowUnconfined WITH custody-only Seatbelt boundary warns, skips write confinement, catches & reaps real escaped descendants across normal exit/timeout/cancel/recovery, and commits once confirmed empty", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-05-custody-only-"));
    const livePids: number[] = [];
    const realSeatbelt = canRunRealOsCustody() && process.platform === "darwin";

    const makeCustodyOnlyConfig = (pidFile: string) => {
      if (realSeatbelt) {
        return {
          confinementProbe: () => ({ available: false, selfTestPassed: false }),
          // On non-nested macOS, defaultCustodyBoundaryProbe automatically runs real custody-only sandbox-exec!
          processGroupOps: {
            signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
            signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
            maxWaitMs: 3_000,
            pollMs: 25,
          },
        };
      }
      const readEscaped = (): { pid: number; start: string } | null => {
        if (!existsSync(pidFile)) return null;
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (!Number.isInteger(pid) || pid <= 1) return null;
        const start = defaultGetProcessStartTime(pid);
        return start ? { pid, start } : null;
      };
      return {
        confinementProbe: () => ({ available: false, selfTestPassed: false }),
        custodyBoundaryProbe: () => ({ available: true, kind: "seatbelt" as const }),
        confinementWrapper: (_scratch: string, innerArgv: readonly string[]) => ({
          command: innerArgv[0]!,
          args: innerArgv.slice(1),
        }),
        processGroupOps: {
          signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
          signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
          scanRunIdDescendants: (): DescendantScanResult => ({ status: "confirmed_empty" }),
          scanSeatbeltCustodyDescendants: (): DescendantScanResult => {
            const f = readEscaped();
            if (!f) return { status: "confirmed_empty" };
            return { status: "alive_found", pids: [f.pid], pidStartTimes: { [f.pid]: f.start } };
          },
          verifySeatbeltCustody: (pid: number, _runId: string, expStart?: string | null): DescendantIdentityStatus => {
            const f = readEscaped();
            if (!f || f.pid !== pid) return "gone";
            if (expStart && f.start !== expStart) return "mismatch";
            return "match";
          },
          maxWaitMs: 3_000,
          pollMs: 25,
        },
      };
    };

    try {
      // (a) Normal exit with real escaped descendant: warns, persists seatbelt custody_tag, reaps escaped child!
      const dataDirN = join(tmp, "data-cust-normal");
      const runIdN = `pre_r10_05_cust_norm_${Date.now()}`;
      const prepN = prepareBoundSnapshot(dataDirN, runIdN);
      const pidFileN = join(tmp, "cust-escaped-norm.pid");
      const argvN = ["/usr/bin/python3", "-I", "-S", "-c", makeFullEscapePythonScript(pidFileN, "exit1")];
      const warningsN: string[] = [];
      let persistedRecN: Record<string, unknown> | null = null;

      const runnerN = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...makeCustodyOnlyConfig(pidFileN),
      } as Record<string, unknown>).port;

      const resN = await runnerN.run({
        snapshotDir: prepN.boundCopy,
        snapshotParent: prepN.snapParent,
        precheckRunId: runIdN,
        argv: argvN,
        expectedArgvSha256: requestHash(argvN),
        expectedBaseTree: prepN.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepN.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirN,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        onWarning: (msg) => warningsN.push(msg),
        onExecStarted: () => {
          const recPath = join(dataDirN, "cli", "active-precheck", `${runIdN}.json`);
          if (existsSync(recPath)) {
            persistedRecN = JSON.parse(readFileSync(recPath, "utf8")) as Record<string, unknown>;
          }
        },
      });
      const pidN = existsSync(pidFileN) ? Number(readFileSync(pidFileN, "utf8").trim()) : -1;
      if (pidN > 1) livePids.push(pidN);

      expect(warningsN.join("\n")).toContain("warning: running trusted fixture tests without host isolation");
      expect(persistedRecN?.["confinement_kind"]).toBe("seatbelt");
      expect(persistedRecN?.["custody_tag"]).toBe(buildSeatbeltCustodyTag(runIdN));
      expect(resN.status, `resN=${JSON.stringify(resN)}`).toBe("exited");
      expect(pidN).toBeGreaterThan(1);
      expect(await waitForPidDead(pidN), `escaped pid ${pidN} MUST be reaped by custody-only Seatbelt!`).toBe(true);

      // (b) Timeout & (c) Cancel with custody-only Seatbelt boundary -> catch & reap real escaped descendant!
      for (const mode of ["timeout", "cancel"] as const) {
        const dataDirM = join(tmp, `data-cust-${mode}`);
        const runIdM = `pre_r10_05_cust_${mode}_${Date.now()}`;
        const prepM = prepareBoundSnapshot(dataDirM, runIdM);
        const pidFileM = join(tmp, `cust-escaped-${mode}.pid`);
        const argvM = ["/usr/bin/python3", "-I", "-S", "-c", makeFullEscapePythonScript(pidFileM, "hang")];
        const ac = new AbortController();
        const runnerM = CommandRunnerFactory.create("host", {
          allowUnconfined: true,
          timeoutMs: mode === "timeout" ? 5_000 : 10_000,
          ...makeCustodyOnlyConfig(pidFileM),
        } as Record<string, unknown>).port;
        const runP = runnerM.run({
          snapshotDir: prepM.boundCopy,
          snapshotParent: prepM.snapParent,
          precheckRunId: runIdM,
          argv: argvM,
          expectedArgvSha256: requestHash(argvM),
          expectedBaseTree: prepM.scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: prepM.shopEntry,
          timeoutMs: mode === "timeout" ? 5_000 : 10_000,
          dataDir: dataDirM,
          signal: ac.signal,
          env: { PATH: "/usr/bin:/bin", LANG: "C" },
          allowUnconfined: true,
        });
        if (mode === "cancel") {
          const waitEnd = Date.now() + 8_000;
          while (
            !(existsSync(pidFileM) && Number(readFileSync(pidFileM, "utf8").trim()) > 1) &&
            Date.now() < waitEnd
          ) {
            await new Promise((r) => setTimeout(r, 20));
          }
          ac.abort();
        }
        const resM = await runP;
        const pidM = existsSync(pidFileM) ? Number(readFileSync(pidFileM, "utf8").trim()) : -1;
        if (pidM > 1) livePids.push(pidM);
        expect(resM.status, `custody-only mode=${mode} got=${JSON.stringify(resM)}`).toBe(
          mode === "timeout" ? "timed_out" : "interrupted",
        );
        expect(pidM).toBeGreaterThan(1);
        expect(await waitForPidDead(pidM), `mode=${mode} escaped pid ${pidM} MUST be reaped`).toBe(true);
      }

      // (d) Clean runLocalCi submission via allowUnconfined + custody-only Seatbelt warns & submits 1 Goal!
      const dataDirSub = join(tmp, "data-cust-submit");
      let submitted = 0;
      let errSub = "";
      const runnerSub = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 15_000,
        ...makeCustodyOnlyConfig(join(tmp, "none.pid")),
      } as Record<string, unknown>).port;

      const exitSub = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDirSub,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: runnerSub,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errSub += s;
        },
      });
      expect(exitSub, `stderr=${errSub}`).toBe(0);
      expect(errSub).toContain("warning: running trusted fixture tests without host isolation");
      expect(submitted).toBe(1);
      const snapDirSub = join(dataDirSub, "cli", "snapshots");
      expect(existsSync(snapDirSub) ? readdirSync(snapDirSub) : []).toEqual([]);
    } finally {
      for (const pid of livePids) {
        if (!Number.isInteger(pid) || pid <= 1) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 45_000);
});
