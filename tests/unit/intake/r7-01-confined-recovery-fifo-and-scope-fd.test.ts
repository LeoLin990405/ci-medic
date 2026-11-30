// R7-01 Canon TDD tests (A1 C1 + C2, A2 #1: C7-INT-02 steps 5-6, R44b):
// 1. Traversal run_id ("../../outside") in recovery JSON is rejected fail-closed BEFORE any open/signal/unlink;
//    0 outside files deleted, 0 signals sent, bad record retained.
// 2. Mismatched recovery filename (filename !== `${run_id}.json` / `pg-${pgid}-${run_id}.json`) fails closed
//    with 0 signals and 0 deletions.
// 3. Crafted FIFO at active-precheck/<run_id>.lock NEVER blocks startup recovery (opened O_RDONLY|O_NOFOLLOW|O_NONBLOCK
//    + fstat isFile check), returns ok: false promptly (< 1500ms), preserves FIFO and records untouched.
// 4. Descendant calling setsid() + execve("/bin/sleep", ..., {}) (escaped PGID AND stripped CIMEDIC_PRECHECK_RUN_ID)
//    still holds inherited flock(LOCK_SH) on <run_id>.scope -> host runner returns cleanup_unconfirmed (0 Goals,
//    snapshot retained), recovery stays blocked until descendant dies, then recovers & cleans up cleanly.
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
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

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

describe("R7-01 confined recovery lease validation, non-blocking FIFO safety, and inherited LOCK_SH scope fd proof", () => {
  it("A1 C1 / A2 #1: rejects traversal run_id and mismatched recovery filename with 0 signals and 0 deletions (including outside sentinel)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-01-trav-"));
    try {
      const dataDir = join(tmp, "data");
      const activeDir = join(dataDir, "cli", "active-precheck");
      const pendingDir = join(dataDir, "cli", "pending-cleanup");
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });
      mkdirSync(pendingDir, { recursive: true, mode: 0o700 });

      // Outside sentinel file that traversal `../../../victim.lock` would target if run_id were not validated!
      const victimLock = join(tmp, "victim.lock");
      writeFileSync(victimLock, "MUST_SURVIVE", { mode: 0o600 });

      // Case A: traversal run_id in active-precheck
      const travRunId = "../../../victim";
      const travRecPath = join(activeDir, "trav.json");
      writeFileSync(
        travRecPath,
        JSON.stringify({
          run_id: travRunId,
          pgid: 999991,
          launcher_pid: 999991,
          launcher_start_time: "1.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${travRunId}`,
          snapshot_parent: null,
        }),
        { mode: 0o600 },
      );

      let signalsSent = 0;
      const resA = await reconcilePendingPrecheckCleanups(dataDir, {
        signalGroup: () => {
          signalsSent += 1;
        },
        signalLeader: () => {
          signalsSent += 1;
        },
        signalDescendant: () => {
          signalsSent += 1;
        },
      });
      expect(resA.ok).toBe(false);
      expect(signalsSent).toBe(0);
      expect(existsSync(victimLock), "outside victim.lock MUST NOT be deleted via run_id traversal").toBe(true);
      expect(readFileSync(victimLock, "utf8")).toBe("MUST_SURVIVE");
      expect(existsSync(travRecPath), "invalid traversal record MUST be retained untouched").toBe(true);

      // Case B: valid run_id format, but filename does NOT match `${run_id}.json`
      const dataDirB = join(tmp, "dataB");
      const activeDirB = join(dataDirB, "cli", "active-precheck");
      const snapRootB = join(dataDirB, "cli", "precheck-snapshots");
      mkdirSync(activeDirB, { recursive: true, mode: 0o700 });
      const validRunId = "pre_r7_01_valid_run_0001";
      const snapB = join(snapRootB, validRunId);
      mkdirSync(join(snapB, "copy"), { recursive: true, mode: 0o700 });
      writeFileSync(
        join(snapB, ".cimedic-snapshot.json"),
        JSON.stringify({
          run_id: validRunId,
          pgid: null,
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${validRunId}`,
        }),
        { mode: 0o600 },
      );
      const mismatchedPath = join(activeDirB, "spoofed-filename.json");
      writeFileSync(
        mismatchedPath,
        JSON.stringify({
          run_id: validRunId,
          pgid: 999992,
          launcher_pid: 999992,
          launcher_start_time: "1.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${validRunId}`,
          snapshot_parent: snapB,
        }),
        { mode: 0o600 },
      );

      let signalsB = 0;
      const resB = await reconcilePendingPrecheckCleanups(dataDirB, {
        signalGroup: () => {
          signalsB += 1;
        },
        signalLeader: () => {
          signalsB += 1;
        },
        signalDescendant: () => {
          signalsB += 1;
        },
      });
      expect(resB.ok).toBe(false);
      expect(signalsB).toBe(0);
      expect(existsSync(mismatchedPath), "mismatched record file MUST NOT be deleted").toBe(true);
      expect(existsSync(snapB), "snapshot referenced by mismatched record MUST NOT be deleted").toBe(true);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 15_000);

  it("A1 C1 / A2 #1: crafted FIFO at active-precheck/<run_id>.lock fails closed immediately without blocking startup recovery", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-01-fifo-"));
    try {
      const dataDir = join(tmp, "data");
      const activeDir = join(dataDir, "cli", "active-precheck");
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });

      const runId = "pre_r7_01_fifo_lock_0001";
      const fifoPath = join(activeDir, `${runId}.lock`);
      const mk = spawnSync("/usr/bin/mkfifo", [fifoPath], { encoding: "utf8" });
      expect(mk.status, `mkfifo stderr=${mk.stderr}`).toBe(0);

      const recPath = join(activeDir, `${runId}.json`);
      writeFileSync(
        recPath,
        JSON.stringify({
          run_id: runId,
          pgid: 999993,
          launcher_pid: 999993,
          launcher_start_time: "1.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
          snapshot_parent: null,
        }),
        { mode: 0o600 },
      );

      // Safety unblocker for RED verification: if blocking O_WRONLY hangs on FIFO, unblock after 1.8s
      // so RED fails cleanly on the < 1500ms non-blocking assertion instead of hanging the worker forever.
      const unblocker = spawn(
        (process as unknown as { execPath: string }).execPath,
        [
          "-e",
          `const fs = require("node:fs"); setTimeout(() => { try { const fd = fs.openSync(${JSON.stringify(fifoPath)}, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); fs.closeSync(fd); } catch {} }, 1800);`,
        ],
        { stdio: "ignore" },
      );
      try {
        const t0 = Date.now();
        const res = await reconcilePendingPrecheckCleanups(dataDir);
        const elapsed = Date.now() - t0;

        expect(elapsed, `FIFO lock open must be non-blocking (elapsed=${elapsed}ms)`).toBeLessThan(1_500);
        expect(res.ok).toBe(false);
        expect(res.blocked.length).toBeGreaterThanOrEqual(1);
        expect(existsSync(fifoPath), "FIFO lock file must not be deleted on fail-closed").toBe(true);
        expect(existsSync(recPath), "record file must not be deleted on fail-closed").toBe(true);
      } finally {
        try {
          unblocker.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 10_000);

  it("A1 C2: setsid() + clean-env execve() escaped descendant is caught via inherited LOCK_SH <run_id>.scope (cleanup_unconfirmed, 0 Goals, snapshot retained until descendant exits)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-01-scope-"));
    let escapedPid = 0;
    try {
      const dataDir = join(tmp, "data");
      const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures", "TRUSTED.lock"), "utf8")) as {
        entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
      };
      const shopEntry = lock.entries.find((e) => e.name === "shop")!;
      const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;

      const runId = `pre_r7_01_scope_${Date.now()}`;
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

      // Target forks a child that calls setsid() AND execve("/bin/sleep", ..., {}) ->
      // escapes original PGID AND has completely empty envp (NO CIMEDIC_PRECHECK_RUN_ID!),
      // while parent target immediately exits 1 with failing TAP output!
      const pidFile = join(tmp, "escaped-clean.pid");
      const pyScript = [
        "import os, sys",
        "pid = os.fork()",
        "if pid == 0:",
        "    os.setsid()",
        "    dn = os.open('/dev/null', os.O_WRONLY)",
        "    os.dup2(dn, 1)",
        "    os.dup2(dn, 2)",
        "    os.close(dn)",
        "    os.execve('/bin/sleep', ['/bin/sleep', '20'], {})",
        `open(${JSON.stringify(pidFile)}, 'w').write(str(pid))`,
        "print('not ok 1')",
        "print('# fail 1')",
        "sys.exit(1)",
      ].join("\n");
      const argv = ["/usr/bin/python3", "-I", "-S", "-c", pyScript];

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        confinementProbe: () => ({ available: false, selfTestPassed: false, kind: "none" as const }),
        custodyBoundaryProbe: () => ({ available: true, kind: "custom" as const }),
        confinementWrapper: (_scratchDir: string, innerArgv: readonly string[]) => ({
          command: innerArgv[0]!,
          args: innerArgv.slice(1),
        }),
        custodyWriteIsolationProbe: () => ({ isolated: true }),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          maxWaitMs: 300,
          pollMs: 30,
        },
      }).port;

      const res = await runner.run({
        snapshotDir: boundCopy,
        snapshotParent: snapParent,
        precheckRunId: runId,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        timeoutMs: 10_000,
        dataDir,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        allowUnconfined: true,
      });

      expect(existsSync(pidFile), "target must have spawned setsid+clean-env child").toBe(true);
      escapedPid = Number(readFileSync(pidFile, "utf8").trim());
      expect(escapedPid).toBeGreaterThan(1);
      expect(isPidAlive(escapedPid), "setsid+clean-env escaped child must still be alive").toBe(true);

      // MUST refuse cleanup confirmation because <run_id>.scope LOCK_SH is still held by escapedPid!
      expect(res.status, `unexpected result=${JSON.stringify(res)}`).toBe("cleanup_unconfirmed");
      if (res.status === "cleanup_unconfirmed") {
        expect(res.cleanupConfirmed).toBe(false);
        expect(res.reason).toMatch(/scope|descendant/i);
      }

      // While escapedPid is alive, startup recovery AND subsequent runLocalCi MUST stay blocked (0 Goals)!
      let submitted = 0;
      let errOut = "";
      const blockedExit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        reconcileOps: { maxWaitMs: 150, pollMs: 30 },
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });
      expect(blockedExit, `stderr=${errOut}`).toBe(2);
      expect(submitted).toBe(0);
      expect(existsSync(snapParent), "snapshot must be retained while scope LOCK_SH is held").toBe(true);

      // Once the escaped setsid+clean-env descendant exits, recovery succeeds and removes snapshot + lock + scope!
      process.kill(escapedPid, "SIGKILL");
      const waitDeadEnd = Date.now() + 1_000;
      while (isPidAlive(escapedPid) && Date.now() < waitDeadEnd) {
        await new Promise((r) => setTimeout(r, 20));
      }

      const recAfter = await reconcilePendingPrecheckCleanups(dataDir, { maxWaitMs: 500, pollMs: 30 });
      expect(recAfter.ok, JSON.stringify(recAfter)).toBe(true);
      expect(recAfter.recovered).toContain(runId);
      expect(existsSync(snapParent)).toBe(false);
      expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.scope`))).toBe(false);
      expect(existsSync(join(dataDir, "cli", "active-precheck", `${runId}.lock`))).toBe(false);
    } finally {
      if (escapedPid > 1) {
        try {
          process.kill(escapedPid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
