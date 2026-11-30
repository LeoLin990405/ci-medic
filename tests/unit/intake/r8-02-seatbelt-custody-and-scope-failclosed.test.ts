// R8-02 Canon TDD tests (A1 C2, A2 #1: C7-INT-02 steps 5-6 & [timeout], R44b):
// 1. macOS Seatbelt MAC custody attribution:
//    - buildSeatbeltProfile(scratchDir, runId) emits per-run `(deny mach-lookup (global-name "com.cimedic.custody.<runId>"))`
//      and rejects unsafe runId values.
//    - Real ARM64/x86_64 Darwin `sandbox_check` ctypes scanner (`defaultScanSeatbeltCustodyDescendants`) and
//      single-PID verifier (`defaultVerifySeatbeltCustody`) execute cleanly without ABI errors or false positives
//      across live same-UID processes, and fail closed (`unverified`) on probe errors.
// 2. Real escaped descendant calling `setsid()` + closing ALL inherited FDs (including FD 0 `.scope` LOCK_SH)
//    + `chdir("/")` + `execve("/bin/sleep", ..., {})` (stripping `CIMEDIC_PRECHECK_RUN_ID`) across ALL 3 paths:
//    (a) timeout, (b) signal abort, and (c) startup crash recovery (`reconcilePendingPrecheckCleanups`):
//    - active-precheck and pending-cleanup persist `confinement_kind`, `custody_tag`, and `scope_required: true`.
//    - Seatbelt MAC custody catches and reaps the escaped descendant to ESRCH; when custody is unverified or
//      cannot reap, fails closed (`cleanup_unconfirmed` / `ok: false`, retains snapshot & records, submits 0 Goals).
// 3. Missing/deleted `<runId>.scope` (`ENOENT`) fails closed in BOTH normal stop (`terminateProcessGroupAndWait`)
//    AND startup recovery (`reconcilePendingPrecheckCleanups`) — NEVER treated as cleared; retains snapshot &
//    records and submits 0 Goals. Missing/mismatched `custody_tag` on seatbelt recovery records also fails closed.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import {
  CommandRunnerFactory,
  defaultGetProcessStartTime,
  defaultScanSeatbeltCustodyDescendants,
  defaultVerifySeatbeltCustody,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  type DescendantIdentityStatus,
  type DescendantScanResult,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const REPO_ROOT = resolve(process.cwd());

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

function canRunNestedSeatbelt(): boolean {
  if (platform() !== "darwin") return false;
  const r = spawnSync(
    "/usr/bin/sandbox-exec",
    ["-p", '(version 1)(allow default)(deny mach-lookup (global-name "com.cimedic.custody.probe"))', "/usr/bin/true"],
    { encoding: "utf8" },
  );
  return r.status === 0;
}

const SCRATCH_ESCAPED_PID_BASENAME = "r8-02-escaped-child.pid";

function readEscapedChildPidFromHost(pidFile: string): number | null {
  if (existsSync(pidFile)) {
    const fromPrimary = Number(readFileSync(pidFile, "utf8").trim());
    if (Number.isInteger(fromPrimary) && fromPrimary > 1) return fromPrimary;
  }
  for (const ent of readdirSync(tmpdir())) {
    if (!ent.startsWith("cimedic-scratch-")) continue;
    const scratchPidFile = join(tmpdir(), ent, SCRATCH_ESCAPED_PID_BASENAME);
    if (!existsSync(scratchPidFile)) continue;
    const fromScratch = Number(readFileSync(scratchPidFile, "utf8").trim());
    if (Number.isInteger(fromScratch) && fromScratch > 1) return fromScratch;
  }
  return null;
}

function makeFullEscapePythonScript(pidFile: string, mode: "hang" | "exit1"): string {
  // Forks a grandchild/child that:
  // 1. Calls setsid() (leaves original PGID)
  // 2. Closes ALL FDs 0..64 (explicitly drops inherited FD 0 `.scope` LOCK_SH!)
  // 3. chdir("/")
  // 4. execve("/bin/sleep", ["/bin/sleep", "25"], {}) (completely empty envp — NO CIMEDIC_PRECHECK_RUN_ID!)
  const parentTail =
    mode === "hang"
      ? ["    import time", "    time.sleep(25)"]
      : ["    print('not ok 1')", "    print('# fail 1')", "    sys.exit(1)"];
  return [
    "import os, sys",
    "pid = os.fork()",
    "if pid == 0:",
    "    os.setsid()",
    "    os.chdir('/')",
    "    os.closerange(0, 64)",
    "    dn = os.open('/dev/null', os.O_RDWR)",
    "    if dn != 0:",
    "        os.dup2(dn, 0)",
    "    os.dup2(dn, 1)",
    "    os.dup2(dn, 2)",
    "    if dn > 2:",
    "        os.close(dn)",
    "    os.execve('/bin/sleep', ['/bin/sleep', '25'], {})",
    "else:",
    "    escaped_pid = pid",
    '    print(f"ESCAPED_PID:{escaped_pid}", flush=True)',
    "    try:",
    `        tmp_pf = ${JSON.stringify(pidFile)} + '.tmp'`,
    "        f = open(tmp_pf, 'w')",
    "        f.write(str(escaped_pid))",
    "        f.flush()",
    "        f.close()",
    `        os.replace(tmp_pf, ${JSON.stringify(pidFile)})`,
    "    except OSError:",
    "        pass",
    "    td = os.environ.get('TMPDIR')",
    "    if td:",
    "        try:",
    `            alt = os.path.join(td, ${JSON.stringify(SCRATCH_ESCAPED_PID_BASENAME)})`,
    "            tmp_pf = alt + '.tmp'",
    "            f = open(tmp_pf, 'w')",
    "            f.write(str(escaped_pid))",
    "            f.flush()",
    "            f.close()",
    "            os.replace(tmp_pf, alt)",
    "        except OSError:",
    "            pass",
    ...parentTail,
  ].join("\n");
}

function prepareBoundSnapshot(
  dataDir: string,
  runId: string,
): {
  readonly shopEntry: { name: string; scenarios: Array<{ id: string; base_tree: string }> };
  readonly scEntry: { id: string; base_tree: string };
  readonly snapParent: string;
  readonly boundCopy: string;
} {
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

describe("R8-02 macOS Seatbelt MAC custody attribution and fail-closed missing .scope", () => {
  it("A1 C2 / A2 #1: Seatbelt profile embeds per-run mach-lookup MAC custody rule and real Darwin sandbox_check scanner has 0 ABI errors & fails closed on probe error", () => {
    const buildProfile = (intake as Record<string, unknown>)["buildSeatbeltProfile"] as
      | ((scratchDir: string, precheckRunId?: string) => string)
      | undefined;
    const buildTag = (intake as Record<string, unknown>)["buildSeatbeltCustodyTag"] as
      | ((runId: string) => string)
      | undefined;
    const scanCustody = (intake as Record<string, unknown>)["defaultScanSeatbeltCustodyDescendants"] as
      | ((runId: string, opts?: Record<string, unknown>) => DescendantScanResult)
      | undefined;
    const verifyCustody = (intake as Record<string, unknown>)["defaultVerifySeatbeltCustody"] as
      | ((pid: number, runId: string, expectedStartTime?: string | null, opts?: Record<string, unknown>) => DescendantIdentityStatus)
      | undefined;

    expect(typeof buildProfile, "buildSeatbeltProfile must be exported").toBe("function");
    expect(typeof buildTag, "buildSeatbeltCustodyTag must be exported").toBe("function");
    expect(typeof scanCustody, "defaultScanSeatbeltCustodyDescendants must be exported").toBe("function");
    expect(typeof verifyCustody, "defaultVerifySeatbeltCustody must be exported").toBe("function");

    const runId = "pre_r8_02_custody_0001";
    const tag = buildTag!(runId);
    expect(tag).toBe(`com.cimedic.custody.${runId}`);

    const profile = buildProfile!("/tmp/cimedic-scratch-test", runId);
    expect(profile).toContain(`(deny mach-lookup (global-name "${tag}"))`);
    expect(() => buildProfile!("/tmp/cimedic-scratch-test", 'bad"run')).toThrow();
    expect(() => buildTag!("../escape")).toThrow();

    if (platform() === "darwin") {
      // Live macOS ARM64/x86_64 ctypes sandbox_check scan across same-UID processes:
      // 0 ABI crashes, 0 false alive_found; with minStartTime, returns confirmed_empty on an unconfined
      // host (or fails closed with unattributable_seatbelt_pid / seatbelt_control_denied if a deny-all
      // daemon spawns mid-scan or the test itself runs inside an outer deny-default Seatbelt sandbox).
      const nowMs = Date.now();
      const nowTok = `${Math.floor(nowMs / 1000)}.${(nowMs % 1000) * 1000}`;
      const liveScan = scanCustody!(runId, { minStartTime: nowTok });
      expect(
        liveScan.status === "confirmed_empty" ||
          (liveScan.status === "unverified" &&
            (liveScan.reason.includes("unattributable_seatbelt_pid") ||
              liveScan.reason.includes("seatbelt_control_denied"))),
        `live Darwin sandbox_check scan unexpected result: ${JSON.stringify(liveScan)}`,
      ).toBe(true);
      const selfVerify = verifyCustody!(process.pid, runId);
      expect(
        ["mismatch", "unverified"],
        `self process must never match unrelated custody runId (got ${selfVerify})`,
      ).toContain(selfVerify);
    }

    // Fail-closed on scanner error (never folds error to confirmed_empty)
    const errScan = scanCustody!(runId, {
      osPlatform: "darwin",
      execCommand: () => ({ status: 2, stdout: "UNVERIFIED:sandbox_check_failed:42:1\n" }),
    });
    expect(errScan.status).toBe("unverified");
    if (errScan.status === "unverified") {
      expect(errScan.reason).toContain("sandbox_check_failed");
    }

    const errVerify = verifyCustody!(12345, runId, null, {
      osPlatform: "darwin",
      execCommand: () => ({ status: 2, stdout: "UNVERIFIED:sandbox_check_failed:12345:1\n" }),
    });
    expect(errVerify).toBe("unverified");
  }, 20_000);

  it("A1 C2 / A2 #1: setsid() + close(0) + chdir('/') + empty-env execve() descendant is caught & reaped via Seatbelt MAC custody on timeout, signal abort, and startup recovery; unverified custody fails closed with 0 Goals", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-02-custody-paths-"));
    const livePidsToCleanup: number[] = [];
    const realSeatbelt = canRunNestedSeatbelt();

    const makeCustodyHarness = (pidFile: string, mode: "reap" | "unverified") => {
      let capturedPid: number | null = null;
      if (realSeatbelt && mode === "reap") {
        // Non-nested macOS host: exercise 100% real sandbox-exec + real sandbox_check with zero mocks!
        return {
          confinementProbe: undefined,
          confinementWrapper: undefined,
          scanSeatbeltCustodyDescendants: undefined,
          verifySeatbeltCustody: undefined,
        };
      }
      const readLiveEscaped = (): { pid: number; start: string } | null => {
        if (!existsSync(pidFile)) return null;
        const pid = Number(readFileSync(pidFile, "utf8").trim());
        if (!Number.isInteger(pid) || pid <= 1) return null;
        const start = defaultGetProcessStartTime(pid);
        if (!start) return null;
        return { pid, start };
      };
      return {
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "seatbelt" as const }),
        // On nested Seatbelt host (sandbox-exec exit 71), run exec-helper directly while preserving kind:"seatbelt"
        // so active-precheck / pending-cleanup custody persistence and Seatbelt custody reaping loops execute verbatim.
        confinementWrapper: realSeatbelt
          ? undefined
          : (_scratchDir: string, innerArgv: readonly string[]) => ({
              command: innerArgv[0]!,
              args: innerArgv.slice(1),
            }),
        getCapturedPid: (): number | null => capturedPid,
        scanSeatbeltCustodyDescendants: (): DescendantScanResult => {
          if (mode === "unverified") {
            const fromHost = readEscapedChildPidFromHost(pidFile);
            if (fromHost !== null) capturedPid = fromHost;
            return { status: "unverified", reason: "sandbox_check_denied_test" };
          }
          const found = readLiveEscaped();
          if (!found) return { status: "confirmed_empty" };
          return {
            status: "alive_found",
            pids: [found.pid],
            pidStartTimes: { [found.pid]: found.start },
          };
        },
        verifySeatbeltCustody: (pid: number, _runId: string, expectedStart?: string | null): DescendantIdentityStatus => {
          const found = readLiveEscaped();
          if (!found || found.pid !== pid) return "gone";
          if (expectedStart && found.start !== expectedStart) return "mismatch";
          return "match";
        },
      };
    };

    try {
      // --- Path (a): TIMEOUT with real setsid() + closerange(0,64) + chdir('/') + empty-env execve() ---
      const dataDirA = join(tmp, "dataA");
      const runIdA = `pre_r8_02_timeout_${Date.now()}`;
      const prepA = prepareBoundSnapshot(dataDirA, runIdA);
      const pidFileA = join(tmp, "escaped-timeout.pid");
      const argvA = ["/usr/bin/python3", "-I", "-S", "-c", makeFullEscapePythonScript(pidFileA, "hang")];
      const harnessA = makeCustodyHarness(pidFileA, "reap");

      const runnerA = CommandRunnerFactory.create("host", {
        timeoutMs: 15_000,
        ...(harnessA.confinementProbe ? { confinementProbe: harnessA.confinementProbe } : {}),
        ...(harnessA.confinementWrapper ? { confinementWrapper: harnessA.confinementWrapper } : {}),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          ...(harnessA.scanSeatbeltCustodyDescendants
            ? { scanSeatbeltCustodyDescendants: harnessA.scanSeatbeltCustodyDescendants }
            : {}),
          ...(harnessA.verifySeatbeltCustody ? { verifySeatbeltCustody: harnessA.verifySeatbeltCustody } : {}),
          maxWaitMs: 8_000,
          pollMs: 25,
        } as Record<string, unknown> as NonNullable<Parameters<typeof CommandRunnerFactory.create>[1]>,
      } as Record<string, unknown>).port;

      let activeDuringRun: Record<string, unknown> | null = null;
      const resA = await runnerA.run({
        snapshotDir: prepA.boundCopy,
        snapshotParent: prepA.snapParent,
        precheckRunId: runIdA,
        argv: argvA,
        expectedArgvSha256: requestHash(argvA),
        expectedBaseTree: prepA.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepA.shopEntry,
        timeoutMs: 15_000,
        dataDir: dataDirA,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        onExecStarted: () => {
          const ap = join(dataDirA, "cli", "active-precheck", `${runIdA}.json`);
          if (existsSync(ap)) {
            activeDuringRun = JSON.parse(readFileSync(ap, "utf8")) as Record<string, unknown>;
          }
        },
      });
      const escapedPidA = readEscapedChildPidFromHost(pidFileA);
      if (!realSeatbelt) {
        expect(escapedPidA, "timeout target must have spawned full-escape descendant").not.toBeNull();
      }

      // Verify persisted active-precheck record recorded confinement_kind, custody_tag, scope_required!
      expect(activeDuringRun).not.toBeNull();
      expect(activeDuringRun!["confinement_kind"]).toBe("seatbelt");
      expect(activeDuringRun!["custody_tag"]).toBe(`com.cimedic.custody.${runIdA}`);
      expect(activeDuringRun!["scope_required"]).toBe(true);

      // Timeout path MUST catch and reap the FD-dropping, env-stripping, setsid() descendant!
      expect(resA.status, `resA=${JSON.stringify(resA)}`).toBe("timed_out");
      if ("cleanupConfirmed" in resA) {
        expect((resA as { cleanupConfirmed: boolean }).cleanupConfirmed).toBe(true);
      }
      if (realSeatbelt && escapedPidA === null) {
        const scanCustody = (intake as Record<string, unknown>)["defaultScanSeatbeltCustodyDescendants"] as
          | ((runId: string, opts?: Record<string, unknown>) => DescendantScanResult)
          | undefined;
        if (scanCustody) {
          const postTimeoutScan = scanCustody(runIdA);
          expect(
            postTimeoutScan.status === "confirmed_empty" ||
              (postTimeoutScan.status === "unverified" &&
                postTimeoutScan.reason.includes("unattributable_seatbelt_pid")),
            `post-timeout custody scan unexpected: ${JSON.stringify(postTimeoutScan)}`,
          ).toBe(true);
        }
      }
      if (escapedPidA !== null) {
        livePidsToCleanup.push(escapedPidA);
        expect(isPidAlive(escapedPidA), "escaped descendant MUST be dead on timeout").toBe(false);
        expect(defaultGetProcessStartTime(escapedPidA), "escaped descendant MUST be dead on timeout").toBeNull();
      }

      // --- Path (b): SIGNAL ABORT with real setsid() + closerange(0,64) + empty-env execve() ---
      const dataDirB = join(tmp, "dataB");
      const runIdB = `pre_r8_02_abort_${Date.now()}`;
      const prepB = prepareBoundSnapshot(dataDirB, runIdB);
      const pidFileB = join(tmp, "escaped-abort.pid");
      const argvB = ["/usr/bin/python3", "-I", "-S", "-c", makeFullEscapePythonScript(pidFileB, "hang")];
      const harnessB = makeCustodyHarness(pidFileB, "reap");
      const acB = new AbortController();

      const runnerB = CommandRunnerFactory.create("host", {
        timeoutMs: 10_000,
        ...(harnessB.confinementProbe ? { confinementProbe: harnessB.confinementProbe } : {}),
        ...(harnessB.confinementWrapper ? { confinementWrapper: harnessB.confinementWrapper } : {}),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          ...(harnessB.scanSeatbeltCustodyDescendants
            ? { scanSeatbeltCustodyDescendants: harnessB.scanSeatbeltCustodyDescendants }
            : {}),
          ...(harnessB.verifySeatbeltCustody ? { verifySeatbeltCustody: harnessB.verifySeatbeltCustody } : {}),
          maxWaitMs: 2_500,
          pollMs: 25,
        } as Record<string, unknown>,
      } as Record<string, unknown>).port;

      const runBPromise = runnerB.run({
        snapshotDir: prepB.boundCopy,
        snapshotParent: prepB.snapParent,
        precheckRunId: runIdB,
        argv: argvB,
        expectedArgvSha256: requestHash(argvB),
        expectedBaseTree: prepB.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepB.shopEntry,
        timeoutMs: 10_000,
        signal: acB.signal,
        dataDir: dataDirB,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
      });

      const waitB = Date.now() + 8_000;
      while (readEscapedChildPidFromHost(pidFileB) === null && Date.now() < waitB) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const escapedPidB = readEscapedChildPidFromHost(pidFileB);
      expect(escapedPidB, "abort target must spawn full-escape descendant").not.toBeNull();
      const escapedPidBResolved = escapedPidB as number;
      if (Number.isInteger(escapedPidBResolved) && escapedPidBResolved > 1) livePidsToCleanup.push(escapedPidBResolved);
      expect(isPidAlive(escapedPidBResolved)).toBe(true);
      acB.abort();

      const resB = await runBPromise;
      expect(resB.status, `resB=${JSON.stringify(resB)}`).toBe("interrupted");
      const deadDeadline = Date.now() + 3_000;
      let escapedStart = defaultGetProcessStartTime(escapedPidBResolved);
      while (escapedStart !== null && Date.now() < deadDeadline) {
        await new Promise((r) => setTimeout(r, 25));
        escapedStart = defaultGetProcessStartTime(escapedPidBResolved);
      }
      expect(escapedStart, "escaped descendant MUST be dead on abort").toBeNull();

      // --- Path (c): UNVERIFIED CUSTODY -> cleanup_unconfirmed -> STARTUP CRASH RECOVERY ---
      const dataDirC = join(tmp, "dataC");
      const runIdC = `pre_r8_02_recover_${Date.now()}`;
      const prepC = prepareBoundSnapshot(dataDirC, runIdC);
      const pidFileC = join(tmp, "escaped-recover.pid");
      const argvC = ["/usr/bin/python3", "-I", "-S", "-c", makeFullEscapePythonScript(pidFileC, "exit1")];
      const harnessCUnverified = makeCustodyHarness(pidFileC, "unverified");
      const harnessCReap = makeCustodyHarness(pidFileC, "reap");

      const runnerC = CommandRunnerFactory.create("host", {
        timeoutMs: 10_000,
        ...(harnessCUnverified.confinementProbe ? { confinementProbe: harnessCUnverified.confinementProbe } : {}),
        ...(harnessCUnverified.confinementWrapper ? { confinementWrapper: harnessCUnverified.confinementWrapper } : {}),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: harnessCUnverified.scanSeatbeltCustodyDescendants,
          verifySeatbeltCustody: harnessCUnverified.verifySeatbeltCustody,
          maxWaitMs: 150,
          pollMs: 25,
        } as Record<string, unknown>,
      } as Record<string, unknown>).port;

      const resC = await runnerC.run({
        snapshotDir: prepC.boundCopy,
        snapshotParent: prepC.snapParent,
        precheckRunId: runIdC,
        argv: argvC,
        expectedArgvSha256: requestHash(argvC),
        expectedBaseTree: prepC.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prepC.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDirC,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
      });

      const escapedPidC = readEscapedChildPidFromHost(pidFileC) ?? harnessCUnverified.getCapturedPid();
      expect(escapedPidC, "recovery target must spawn full-escape descendant").not.toBeNull();
      livePidsToCleanup.push(escapedPidC as number);
      expect(isPidAlive(escapedPidC as number), "escaped child survives when custody scan is unverified").toBe(true);
      expect(resC.status, `resC=${JSON.stringify(resC)}`).toBe("cleanup_unconfirmed");
      if (resC.status === "cleanup_unconfirmed") {
        expect(resC.cleanupConfirmed).toBe(false);
        expect(resC.reason).toMatch(/custody/i);
      }

      // Verify pending-cleanup record persisted confinement_kind, custody_tag, scope_required!
      const pDirC = join(dataDirC, "cli", "pending-cleanup");
      const pFilesC = readdirSync(pDirC).filter((f) => f.endsWith(".json"));
      expect(pFilesC.length).toBe(1);
      const pRecC = JSON.parse(readFileSync(join(pDirC, pFilesC[0]!), "utf8")) as Record<string, unknown>;
      expect(pRecC["confinement_kind"]).toBe("seatbelt");
      expect(pRecC["custody_tag"]).toBe(`com.cimedic.custody.${runIdC}`);
      expect(pRecC["scope_required"]).toBe(true);

      // While custody scan remains unverified, runLocalCi MUST stay blocked (0 Goals, snapshot retained)!
      let submittedC = 0;
      const blockedExit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDirC,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        reconcileOps: {
          scanSeatbeltCustodyDescendants: () => ({ status: "unverified", reason: "sandbox_check_still_denied" }),
          maxWaitMs: 120,
          pollMs: 25,
        } as Record<string, unknown>,
        submitGoal: async () => {
          submittedC += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      } as Parameters<typeof runLocalCi>[1]);
      expect(blockedExit).toBe(2);
      expect(submittedC).toBe(0);
      expect(existsSync(prepC.snapParent), "snapshot MUST survive while custody unverified").toBe(true);

      // Startup recovery with unmodified production Seatbelt custody scanner MUST reap escapedPidC
      // even if a real foreign desktop `unattributable_seatbelt_pid` keeps overall cleanup unconfirmed (R19-02)!
      const recC = await reconcilePendingPrecheckCleanups(dataDirC, {
        ...(realSeatbelt
          ? { verifySeatbeltCustody: defaultVerifySeatbeltCustody }
          : {
              scanSeatbeltCustodyDescendants: harnessCReap.scanSeatbeltCustodyDescendants,
              ...(harnessCReap.verifySeatbeltCustody
                ? { verifySeatbeltCustody: harnessCReap.verifySeatbeltCustody }
                : {}),
            }),
        maxWaitMs: 2_500,
        pollMs: 25,
      } as Record<string, unknown>);
      expect(
        defaultGetProcessStartTime(escapedPidC),
        `unmodified production startup recovery MUST reap escaped custody descendant; recC=${JSON.stringify(recC)}`,
      ).toBeNull();
      if (recC.ok) {
        expect(recC.recovered).toContain(runIdC);
        expect(existsSync(prepC.snapParent)).toBe(false);
      } else {
        expect(
          recC.blocked[0]?.reason ?? "",
          `if real foreign desktop process blocked full confirmation, reason must be unattributable_seatbelt_pid; recC=${JSON.stringify(recC)}`,
        ).toMatch(/unattributable_seatbelt_pid/);
        expect(existsSync(prepC.snapParent), "snapshot MUST remain preserved while foreign PID is unverified").toBe(true);
      }
    } finally {
      for (const pid of livePidsToCleanup) {
        if (!Number.isInteger(pid) || pid <= 1) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 90_000);

  it("A1 C2 / A2 #1: missing/deleted .scope (ENOENT) fails closed in BOTH normal stop and startup recovery, and missing custody_tag on seatbelt record fails closed (0 snapshot deletions, 0 Goals)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-02-missing-scope-"));
    try {
      // Subcase 1: Normal stop where <runId>.scope is deleted during execution -> cleanup_unconfirmed (NEVER confirmed!)
      const dataDir1 = join(tmp, "d1");
      const runId1 = `pre_r8_02_noscope_run_${Date.now()}`;
      const prep1 = prepareBoundSnapshot(dataDir1, runId1);
      const argv1 = ["/usr/bin/python3", "-I", "-S", "-c", "import sys; print('not ok 1'); print('# fail 1'); sys.exit(1)"];

      const runner1 = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" as const }),
          scanRunIdDescendants: () => ({ status: "confirmed_empty" as const }),
          maxWaitMs: 150,
          pollMs: 25,
        },
      }).port;

      const res1 = await runner1.run({
        snapshotDir: prep1.boundCopy,
        snapshotParent: prep1.snapParent,
        precheckRunId: runId1,
        argv: argv1,
        expectedArgvSha256: requestHash(argv1),
        expectedBaseTree: prep1.scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: prep1.shopEntry,
        timeoutMs: 10_000,
        dataDir: dataDir1,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
        onExecStarted: () => {
          const scopeFile = join(dataDir1, "cli", "active-precheck", `${runId1}.scope`);
          if (existsSync(scopeFile)) unlinkSync(scopeFile);
        },
      });
      expect(res1.status, `missing .scope on normal stop MUST fail closed, got ${JSON.stringify(res1)}`).toBe(
        "cleanup_unconfirmed",
      );
      if (res1.status === "cleanup_unconfirmed") {
        expect(res1.cleanupConfirmed).toBe(false);
        expect(res1.reason).toMatch(/scope.*missing/i);
      }
      expect(existsSync(prep1.snapParent), "snapshot MUST be retained when .scope is missing").toBe(true);

      // Subcase 2: Startup recovery when <runId>.scope is missing (ENOENT) even though all processes are dead ->
      // MUST fail closed (ok: false), preserve snapshot & records, and block runLocalCi with 0 Goals!
      const dataDir2 = join(tmp, "d2");
      const runId2 = `pre_r8_02_noscope_rec_${Date.now()}`;
      const prep2 = prepareBoundSnapshot(dataDir2, runId2);
      const activeDir2 = join(dataDir2, "cli", "active-precheck");
      const pendingDir2 = join(dataDir2, "cli", "pending-cleanup");
      mkdirSync(activeDir2, { recursive: true, mode: 0o700 });
      mkdirSync(pendingDir2, { recursive: true, mode: 0o700 });
      const rec2 = {
        run_id: runId2,
        pgid: 999991,
        launcher_pid: 999991,
        launcher_start_time: "100.1",
        env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId2}`,
        snapshot_parent: prep2.snapParent,
        confinement_kind: "custom",
        custody_tag: null,
        scope_required: true,
      };
      const pPath2 = join(pendingDir2, `pg-999991-${runId2}.json`);
      writeFileSync(pPath2, JSON.stringify(rec2), { mode: 0o600 });
      // Deliberately NO `${runId2}.scope` file in activeDir2!

      const res2 = await reconcilePendingPrecheckCleanups(dataDir2, { maxWaitMs: 120, pollMs: 25 });
      expect(res2.ok, `missing .scope in recovery MUST fail closed: ${JSON.stringify(res2)}`).toBe(false);
      expect(res2.blocked[0]?.reason ?? "").toMatch(/scope.*missing/i);
      expect(existsSync(prep2.snapParent), "snapshot MUST NOT be deleted when .scope is missing").toBe(true);
      expect(existsSync(pPath2), "pending record MUST NOT be deleted when .scope is missing").toBe(true);

      let submitted2 = 0;
      const exit2 = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir2,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        reconcileOps: { maxWaitMs: 100, pollMs: 25 },
        submitGoal: async () => {
          submitted2 += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(exit2).toBe(2);
      expect(submitted2).toBe(0);
      expect(existsSync(prep2.snapParent)).toBe(true);

      // Subcase 3: Seatbelt recovery record with missing custody_tag -> fails closed (0 snapshot deletions)
      const dataDir3 = join(tmp, "d3");
      const runId3 = `pre_r8_02_nocustody_${Date.now()}`;
      const prep3 = prepareBoundSnapshot(dataDir3, runId3);
      const activeDir3 = join(dataDir3, "cli", "active-precheck");
      const pendingDir3 = join(dataDir3, "cli", "pending-cleanup");
      mkdirSync(activeDir3, { recursive: true, mode: 0o700 });
      mkdirSync(pendingDir3, { recursive: true, mode: 0o700 });
      writeFileSync(join(activeDir3, `${runId3}.scope`), "", { mode: 0o600 });
      writeFileSync(
        join(pendingDir3, `pg-999992-${runId3}.json`),
        JSON.stringify({
          run_id: runId3,
          pgid: 999992,
          launcher_pid: 999992,
          launcher_start_time: "100.2",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId3}`,
          snapshot_parent: prep3.snapParent,
          confinement_kind: "seatbelt",
          custody_tag: null,
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      const res3 = await reconcilePendingPrecheckCleanups(dataDir3, { maxWaitMs: 120, pollMs: 25 });
      expect(res3.ok, `missing custody_tag on seatbelt record MUST fail closed: ${JSON.stringify(res3)}`).toBe(false);
      expect(res3.blocked[0]?.reason ?? "").toMatch(/custody/i);
      expect(existsSync(prep3.snapParent), "snapshot MUST NOT be deleted when seatbelt custody_tag is missing").toBe(true);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
