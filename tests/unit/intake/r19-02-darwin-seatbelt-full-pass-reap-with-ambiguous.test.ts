// R19-02 Canon TDD regression tests (A1 C2 + A2 C3: C7-INT-02 steps 5-6, C7-INT-02a [timeout], R44b):
// 1. `DARWIN_SEATBELT_CUSTODY_SCANNER_PY` MUST scan ALL `cur_pids` before concluding (never exiting on
//    the first `unattributable_seatbelt_pid` and discarding later or earlier attributed `match` PIDs).
// 2. When `ambiguous` AND `found` are both non-empty, `defaultScanSeatbeltCustodyDescendants` MUST return
//    `status: "unverified"` carrying `matchedPids` + `matchedPidStartTimes`.
// 3. BOTH normal `CommandRunnerFactory("host")` stop cleanup AND `reconcilePendingPrecheckCleanups` MUST
//    reap all positively-attributed `matchedPids` (verified via `verifySeatbeltCustody`) even while a
//    simulated foreign `unattributable_seatbelt_pid` keeps overall cleanup `unverified` (`cleanup_unconfirmed`,
//    0 snapshot deletions, 0 Goals), and MUST converge to clean recovery once the foreign PID clears.
import { spawn, spawnSync } from "node:child_process";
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
  buildSeatbeltCustodyTag,
  CommandRunnerFactory,
  DARWIN_SEATBELT_CUSTODY_SCANNER_PY,
  defaultGetProcessStartTime,
  defaultScanSeatbeltCustodyDescendants,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  TRUSTED_DARWIN_PYTHON,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

function spawnDetachedSleeper(): { readonly pid: number; readonly startTime: string } {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (!child.pid) throw new Error("failed to spawn sleeper child");
  const startTime = defaultGetProcessStartTime(child.pid) ?? "100.0";
  return { pid: child.pid, startTime };
}

describe("R19-02 full-pass Darwin Seatbelt custody scan and attributed reaping alongside ambiguous PIDs", () => {
  it.skipIf(process.platform !== "darwin")(
    "A1 C2 / A2 C3: DARWIN_SEATBELT_CUSTODY_SCANNER_PY scans ALL cur_pids past ambiguous PIDs and defaultScanSeatbeltCustodyDescendants returns matchedPids + matchedPidStartTimes",
    () => {
    const marker = "run_id = sys.argv[1]";
    const splitIdx = DARWIN_SEATBELT_CUSTODY_SCANNER_PY.indexOf(marker);
    expect(splitIdx, "scanner script must contain run_id = sys.argv[1]").toBeGreaterThan(-1);

    const runMockedScanner = (pidListPy: string, custodyMapPy: string, kinfoMapPy: string) => {
      const stubInjection = [
        "def _sb_call(pid, name_bytes):",
        "    return 0",
        "def list_uid_pids():",
        `    return ('ok', ${pidListPy})`,
        "def query_kinfo(pid):",
        `    return ${kinfoMapPy}.get(pid, ('gone', None))`,
        "def query_seatbelt_custody(pid, tag_bytes):",
        `    return ${custodyMapPy}.get(pid, ('no', None))`,
      ].join("\n");
      const instrumentedPy =
        DARWIN_SEATBELT_CUSTODY_SCANNER_PY.slice(0, splitIdx) +
        "\n" +
        stubInjection +
        "\n" +
        DARWIN_SEATBELT_CUSTODY_SCANNER_PY.slice(splitIdx);
      const pyBin = existsSync(TRUSTED_DARWIN_PYTHON) ? TRUSTED_DARWIN_PYTHON : "/usr/bin/python3";
      return spawnSync(pyBin, ["-I", "-S", "-c", instrumentedPy, "pre_r19_02_scan", "1", "100.0"], {
        encoding: "utf8",
        timeout: 8_000,
      });
    };

    // Case 1: Foreign ambiguous PID appears FIRST in cur_pids BEFORE two attributed match PIDs!
    // Must scan ALL cur_pids and emit BOTH the UNVERIFIED reason AND all matched PIDs + start times!
    const res1 = runMockedScanner(
      "[90001, 90002, 90003]",
      "{90001: ('ambiguous', 'unattributable_seatbelt_pid:90001'), 90002: ('match', None), 90003: ('match', None)}",
      "{90001: ('alive', '100.1'), 90002: ('alive', '100.2'), 90003: ('alive', '100.3')}",
    );
    expect(res1.status, `stderr=${res1.stderr}`).toBe(2);
    expect(res1.stdout.trim()).toBe("UNVERIFIED:unattributable_seatbelt_pid:90001|MATCHED:90002@100.2,90003@100.3");

    // Case 2: Match PID appears BEFORE ambiguous PID, and another match appears AFTER ambiguous PID!
    const res2 = runMockedScanner(
      "[90002, 90001, 90003]",
      "{90001: ('ambiguous', 'unattributable_seatbelt_pid:90001'), 90002: ('match', None), 90003: ('match', None)}",
      "{90001: ('alive', '100.1'), 90002: ('alive', '100.2'), 90003: ('alive', '100.3')}",
    );
    expect(res2.status, `stderr=${res2.stderr}`).toBe(2);
    expect(res2.stdout.trim()).toBe("UNVERIFIED:unattributable_seatbelt_pid:90001|MATCHED:90002@100.2,90003@100.3");

    // Case 3: Parse via defaultScanSeatbeltCustodyDescendants -> structured unverified with matchedPids + matchedPidStartTimes
    const parsed = defaultScanSeatbeltCustodyDescendants("pre_r19_02_scan", {
      osPlatform: "darwin",
      execCommand: () => ({ status: res1.status, stdout: res1.stdout }),
    }) as {
      status: string;
      reason?: string;
      matchedPids?: readonly number[];
      matchedPidStartTimes?: Readonly<Record<number, string>>;
    };
    expect(parsed.status).toBe("unverified");
    expect(parsed.reason).toBe("UNVERIFIED:unattributable_seatbelt_pid:90001");
    expect(parsed.matchedPids).toEqual([90002, 90003]);
    expect(parsed.matchedPidStartTimes).toEqual({ 90002: "100.2", 90003: "100.3" });

    // Case 4: Ambiguous PID with 0 matches -> plain UNVERIFIED with no matchedPids
    const resNoMatch = runMockedScanner(
      "[90001]",
      "{90001: ('ambiguous', 'unattributable_seatbelt_pid:90001')}",
      "{90001: ('alive', '100.1')}",
    );
    expect(resNoMatch.status).toBe(2);
    expect(resNoMatch.stdout.trim()).toBe("UNVERIFIED:unattributable_seatbelt_pid:90001");
    const parsedNoMatch = defaultScanSeatbeltCustodyDescendants("pre_r19_02_scan", {
      osPlatform: "darwin",
      execCommand: () => ({ status: resNoMatch.status, stdout: resNoMatch.stdout }),
    }) as {
      status: string;
      reason?: string;
      matchedPids?: readonly number[];
    };
    expect(parsedNoMatch.status).toBe("unverified");
    expect(parsedNoMatch.reason).toBe("UNVERIFIED:unattributable_seatbelt_pid:90001");
    expect(parsedNoMatch.matchedPids).toBeUndefined();
    },
  );

  it("A1 C2 / A2 C3: BOTH normal runner stop AND reconcilePendingPrecheckCleanups reap attributed matchedPids while preserving unverified fail-closed status alongside foreign ambiguous PID", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-02-reap-"));
    const livePidsToCleanup: number[] = [];
    try {
      // --- Part 1: Normal runner stop (`terminateProcessGroupAndWait`) ---
      const dataDir1 = join(tmp, "d-runner");
      const runId1 = `pre_r19_02_runner_${Date.now()}`;
      const prep1 = prepareBoundSnapshot(dataDir1, runId1);
      const escaped1 = spawnDetachedSleeper();
      const innocent1 = spawnDetachedSleeper();
      livePidsToCleanup.push(escaped1.pid, innocent1.pid);

      const verifiedPids1: number[] = [];
      const runner = CommandRunnerFactory.create("host", {
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: true, selfTestPassed: true, kind: "seatbelt" }),
        confinementWrapper: (_scratchDir, innerArgv) => ({
          command: innerArgv[0]!,
          args: innerArgv.slice(1),
        }),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanSeatbeltCustodyDescendants: () => {
            const matched: number[] = [];
            const starts: Record<number, string> = {};
            if (isPidAlive(escaped1.pid)) {
              matched.push(escaped1.pid);
              starts[escaped1.pid] = escaped1.startTime;
            }
            if (isPidAlive(innocent1.pid)) {
              matched.push(innocent1.pid);
              starts[innocent1.pid] = innocent1.startTime;
            }
            return {
              status: "unverified" as const,
              reason: "UNVERIFIED:unattributable_seatbelt_pid:99999",
              ...(matched.length > 0 ? { matchedPids: matched, matchedPidStartTimes: starts } : {}),
            };
          },
          verifySeatbeltCustody: (pid) => {
            verifiedPids1.push(pid);
            if (!isPidAlive(pid)) return "gone";
            if (pid === escaped1.pid) return "match";
            return "mismatch";
          },
          maxWaitMs: 300,
          pollMs: 25,
        } as Record<string, unknown>,
      } as Record<string, unknown>).port;

      const argv1 = [process.execPath, "-e", "process.exit(1)"];
      const runRes = await runner.run({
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
      });

      expect(runRes.status, `normal stop MUST remain cleanup_unconfirmed while foreign PID exists`).toBe("cleanup_unconfirmed");
      expect(verifiedPids1, "normal stop MUST verify attributed matchedPid before SIGKILL").toContain(escaped1.pid);
      expect(
        defaultGetProcessStartTime(escaped1.pid),
        "normal stop MUST reap positively-attributed matchedPid even while overall scan is unverified",
      ).toBeNull();
      expect(
        isPidAlive(innocent1.pid),
        "unattributed mismatch PID in matchedPids MUST NOT be killed",
      ).toBe(true);
      expect(existsSync(prep1.snapParent), "snapshot MUST survive while overall status is unverified").toBe(true);

      // --- Part 2: Startup recovery (`reconcilePendingPrecheckCleanups` + `runLocalCi`) ---
      const escaped2 = spawnDetachedSleeper();
      const innocent2 = spawnDetachedSleeper();
      livePidsToCleanup.push(escaped2.pid, innocent2.pid);

      const dataDir2 = join(tmp, "d-reconcile");
      const runId2 = `pre_r19_02_rec_${Date.now()}`;
      const prep2 = prepareBoundSnapshot(dataDir2, runId2);
      const activeDir2 = join(dataDir2, "cli", "active-precheck");
      const pendingDir2 = join(dataDir2, "cli", "pending-cleanup");
      mkdirSync(activeDir2, { recursive: true, mode: 0o700 });
      mkdirSync(pendingDir2, { recursive: true, mode: 0o700 });
      writeFileSync(join(activeDir2, `${runId2}.scope`), "scope\n", { mode: 0o600 });
      writeFileSync(
        join(pendingDir2, `pg-999992-${runId2}.json`),
        JSON.stringify({
          run_id: runId2,
          pgid: 999992,
          launcher_pid: 999992,
          launcher_start_time: "100.0",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId2}`,
          snapshot_parent: prep2.snapParent,
          confinement_kind: "seatbelt",
          custody_tag: buildSeatbeltCustodyTag(runId2),
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      let foreignAmbiguousPresent = true;
      const verifiedPids2: number[] = [];
      let submittedGoals = 0;

      const blockedExit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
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
        reconcileOps: {
          scanSeatbeltCustodyDescendants: () => {
            const matched: number[] = [];
            const starts: Record<number, string> = {};
            if (isPidAlive(escaped2.pid)) {
              matched.push(escaped2.pid);
              starts[escaped2.pid] = escaped2.startTime;
            }
            if (isPidAlive(innocent2.pid)) {
              matched.push(innocent2.pid);
              starts[innocent2.pid] = innocent2.startTime;
            }
            if (foreignAmbiguousPresent) {
              return {
                status: "unverified" as const,
                reason: "UNVERIFIED:unattributable_seatbelt_pid:99998",
                ...(matched.length > 0 ? { matchedPids: matched, matchedPidStartTimes: starts } : {}),
              };
            }
            return matched.length > 0
              ? { status: "alive_found" as const, pids: matched, pidStartTimes: starts }
              : { status: "confirmed_empty" as const };
          },
          verifySeatbeltCustody: (pid: number) => {
            verifiedPids2.push(pid);
            if (!isPidAlive(pid)) return "gone" as const;
            if (pid === escaped2.pid) return "match" as const;
            return "mismatch" as const;
          },
          maxWaitMs: 300,
          pollMs: 25,
        } as Record<string, unknown>,
        submitGoal: async () => {
          submittedGoals += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      } as Parameters<typeof runLocalCi>[1]);

      expect(blockedExit, "runLocalCi MUST stay blocked while foreign ambiguous PID persists").toBe(2);
      expect(submittedGoals, "0 Goals may be submitted while foreign PID is unverified").toBe(0);
      expect(verifiedPids2).toContain(escaped2.pid);
      expect(
        defaultGetProcessStartTime(escaped2.pid),
        "reconcilePendingPrecheckCleanups MUST reap attributed matchedPid even while overall scan is unverified",
      ).toBeNull();
      expect(isPidAlive(innocent2.pid), "mismatch PID must remain untouched").toBe(true);
      expect(existsSync(prep2.snapParent), "0 snapshot deletions while foreign ambiguous PID persists").toBe(true);

      // Once foreign ambiguous PID clears -> reconcilePendingPrecheckCleanups confirms empty & deletes snapshot!
      foreignAmbiguousPresent = false;
      const recCleared = await reconcilePendingPrecheckCleanups(dataDir2, {
        scanSeatbeltCustodyDescendants: () =>
          isPidAlive(escaped2.pid)
            ? { status: "alive_found", pids: [escaped2.pid], pidStartTimes: { [escaped2.pid]: escaped2.startTime } }
            : { status: "confirmed_empty" },
        verifySeatbeltCustody: (pid) => (!isPidAlive(pid) ? "gone" : pid === escaped2.pid ? "match" : "mismatch"),
        maxWaitMs: 1_000,
        pollMs: 25,
      });
      expect(recCleared.ok, `recCleared=${JSON.stringify(recCleared)}`).toBe(true);
      expect(recCleared.recovered).toContain(runId2);
      expect(existsSync(prep2.snapParent)).toBe(false);
    } finally {
      for (const pid of livePidsToCleanup) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
