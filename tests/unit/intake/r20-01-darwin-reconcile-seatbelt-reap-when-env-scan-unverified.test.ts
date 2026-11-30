// R20-01 Canon TDD regression tests (A1 #1 + A2 #1 + A1 Imp #3):
// C7-INT-02 steps 5-6, C7-INT-02a [timeout], R44b:
// 1. When Darwin same-UID env scan fails persistently (`status: "unverified"`), startup recovery
//    (`reconcilePendingPrecheckCleanups` / `runLocalCi`) MUST STILL execute the independent Seatbelt
//    custody attribution scan on every pass, verify and reap positively attributed detached
//    env-cleared descendants, and keep overall recovery `unconfirmed` (preserving snapshot dir,
//    pending record, and submitting 0 Goals).
// 2. Same guarantee MUST hold when BOTH env scan AND Seatbelt custody scan return `unverified`
//    with Seatbelt `matchedPids`, and recovery MUST converge once both scans return `confirmed_empty`.
import { spawn, type ChildProcess } from "node:child_process";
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
  defaultGetProcessStartTime,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

function prepareBoundSnapshot(dataDir: string, runId: string) {
  const issuedRoot = getSharedIssuedFixtureRepoRoot();
  const lock = JSON.parse(readFileSync(join(issuedRoot, "fixtures", "TRUSTED.lock"), "utf8")) as {
    entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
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
  return { snapParent, boundCopy };
}

interface DetachedSleeper {
  readonly pid: number;
  readonly startTime: string;
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnDetachedEnvClearedSleeper(): DetachedSleeper {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
    env: {},
  });
  child.unref();
  if (!child.pid) throw new Error("failed to spawn detached sleeper");
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const startTime = defaultGetProcessStartTime(child.pid) ?? "100.0";
  return { pid: child.pid, startTime, child, exited };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

function isSleeperAlive(s: DetachedSleeper): boolean {
  if (s.child.exitCode !== null || s.child.signalCode !== null) return false;
  return isPidAlive(s.pid);
}

describe("R20-01 independent Seatbelt reap when env-tag scan returns persistent unverified", () => {
  it("A1 #1 / A2 #1: reconcilePendingPrecheckCleanups runs Seatbelt attribution scan and reaps detached env-cleared descendant despite persistent unverified env scan, while keeping recovery unconfirmed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-01-env-unverified-"));
    const sleepers: DetachedSleeper[] = [];
    try {
      const escaped = spawnDetachedEnvClearedSleeper();
      const innocent = spawnDetachedEnvClearedSleeper();
      sleepers.push(escaped, innocent);

      const dataDir = join(tmp, "data");
      const runId = `pre_r20_01_a_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const activeDir = join(dataDir, "cli", "active-precheck");
      const pendingDir = join(dataDir, "cli", "pending-cleanup");
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });
      mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(activeDir, `${runId}.scope`), "scope\n", { mode: 0o600 });
      const pendingRecordPath = join(pendingDir, `pg-999991-${runId}.json`);
      writeFileSync(
        pendingRecordPath,
        JSON.stringify({
          run_id: runId,
          pgid: 999991,
          launcher_pid: 999991,
          launcher_start_time: "100.0",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
          snapshot_parent: prep.snapParent,
          confinement_kind: "seatbelt",
          custody_tag: buildSeatbeltCustodyTag(runId),
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      let envScanCalls = 0;
      let custodyScanCalls = 0;
      const verifiedCustodyPids: number[] = [];
      const signaledDescPids: Array<{ pid: number; signal: "SIGKILL" | 0 }> = [];

      const rec = await reconcilePendingPrecheckCleanups(dataDir, {
        scanRunIdDescendants: () => {
          envScanCalls += 1;
          return {
            status: "unverified",
            reason: "UNVERIFIED:sysctl_failed:74884:5",
          };
        },
        scanSeatbeltCustodyDescendants: () => {
          custodyScanCalls += 1;
          const livePids: number[] = [];
          const starts: Record<number, string> = {};
          if (isSleeperAlive(escaped)) {
            livePids.push(escaped.pid);
            starts[escaped.pid] = escaped.startTime;
          }
          if (isSleeperAlive(innocent)) {
            livePids.push(innocent.pid);
            starts[innocent.pid] = innocent.startTime;
          }
          return livePids.length > 0
            ? { status: "alive_found", pids: livePids, pidStartTimes: starts }
            : { status: "confirmed_empty" };
        },
        verifySeatbeltCustody: (pid) => {
          verifiedCustodyPids.push(pid);
          if (pid === escaped.pid) return isSleeperAlive(escaped) ? "match" : "gone";
          if (pid === innocent.pid) return isSleeperAlive(innocent) ? "mismatch" : "gone";
          return "gone";
        },
        signalDescendant: (pid, signal) => {
          signaledDescPids.push({ pid, signal });
          process.kill(pid, signal);
        },
        maxWaitMs: 300,
        pollMs: 25,
      });

      expect(envScanCalls, "env scan must execute").toBeGreaterThan(0);
      expect(
        custodyScanCalls,
        "Seatbelt custody scan MUST execute even when env scan returns unverified",
      ).toBeGreaterThan(0);
      expect(
        verifiedCustodyPids,
        "Seatbelt custody verification MUST run on positively attributed descendant",
      ).toContain(escaped.pid);
      expect(
        signaledDescPids.some((s) => s.pid === escaped.pid && s.signal === "SIGKILL"),
        "detached env-cleared descendant MUST receive SIGKILL via Seatbelt attribution",
      ).toBe(true);

      const exitOutcome = await Promise.race([
        escaped.exited,
        new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
      ]);
      expect(exitOutcome, "detached env-cleared descendant MUST be reaped").not.toBeNull();
      expect(exitOutcome?.signal).toBe("SIGKILL");
      expect(defaultGetProcessStartTime(escaped.pid)).toBeNull();

      expect(isSleeperAlive(innocent), "unrelated mismatch PID MUST remain untouched").toBe(true);

      expect(rec.ok, "overall recovery MUST stay unconfirmed while env scan remains unverified").toBe(false);
      expect(rec.blocked).toHaveLength(1);
      expect(rec.blocked[0]!.reason).toContain("descendant_scan_unverified");
      expect(existsSync(prep.snapParent), "snapshot dir MUST be preserved while recovery is unconfirmed").toBe(true);
      expect(existsSync(pendingRecordPath), "pending record MUST be preserved while recovery is unconfirmed").toBe(true);
    } finally {
      for (const s of sleepers) {
        try {
          process.kill(s.pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1 #1 / A2 #1: runLocalCi reaps Seatbelt matchedPids even when BOTH env scan AND Seatbelt scan are unverified, blocks Goal submission, and converges once scans clear", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-01-double-unverified-"));
    const sleepers: DetachedSleeper[] = [];
    try {
      const escaped = spawnDetachedEnvClearedSleeper();
      sleepers.push(escaped);

      const dataDir = join(tmp, "data");
      const runId = `pre_r20_01_b_${Date.now()}`;
      const prep = prepareBoundSnapshot(dataDir, runId);
      const activeDir = join(dataDir, "cli", "active-precheck");
      const pendingDir = join(dataDir, "cli", "pending-cleanup");
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });
      mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(activeDir, `${runId}.scope`), "scope\n", { mode: 0o600 });
      const pendingRecordPath = join(pendingDir, `pg-999993-${runId}.json`);
      writeFileSync(
        pendingRecordPath,
        JSON.stringify({
          run_id: runId,
          pgid: 999993,
          launcher_pid: 999993,
          launcher_start_time: "100.0",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
          snapshot_parent: prep.snapParent,
          confinement_kind: "seatbelt",
          custody_tag: buildSeatbeltCustodyTag(runId),
          scope_required: true,
        }),
        { mode: 0o600 },
      );

      let submittedGoals = 0;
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
        reconcileOps: {
          scanRunIdDescendants: () => ({
            status: "unverified" as const,
            reason: "UNVERIFIED:sysctl_failed:74885:5",
          }),
          scanSeatbeltCustodyDescendants: () => ({
            status: "unverified" as const,
            reason: "UNVERIFIED:unattributable_seatbelt_pid:99998",
            ...(isSleeperAlive(escaped)
              ? { matchedPids: [escaped.pid], matchedPidStartTimes: { [escaped.pid]: escaped.startTime } }
              : {}),
          }),
          verifySeatbeltCustody: (pid: number) =>
            pid === escaped.pid ? (isSleeperAlive(escaped) ? ("match" as const) : ("gone" as const)) : ("mismatch" as const),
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

      expect(blockedExit, "runLocalCi MUST stay blocked while env/custody scans are unverified").toBe(2);
      expect(submittedGoals, "0 Goals may be submitted while recovery is unconfirmed").toBe(0);

      const exitOutcome = await Promise.race([
        escaped.exited,
        new Promise<null>((r) => setTimeout(() => r(null), 2_000)),
      ]);
      expect(exitOutcome, "Seatbelt matchedPid MUST be reaped even when BOTH env & custody scans are unverified").not.toBeNull();
      expect(exitOutcome?.signal).toBe("SIGKILL");
      expect(existsSync(prep.snapParent), "snapshot dir MUST remain intact while unconfirmed").toBe(true);
      expect(existsSync(pendingRecordPath), "pending record MUST remain intact while unconfirmed").toBe(true);

      // Once both scans clear, recovery converges cleanly and removes snapshot + pending record.
      const recCleared = await reconcilePendingPrecheckCleanups(dataDir, {
        scanRunIdDescendants: () => ({ status: "confirmed_empty" }),
        scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" }),
        verifySeatbeltCustody: () => "gone",
        maxWaitMs: 1_000,
        pollMs: 25,
      });
      expect(recCleared.ok, `recCleared=${JSON.stringify(recCleared)}`).toBe(true);
      expect(recCleared.recovered).toContain(runId);
      expect(existsSync(prep.snapParent)).toBe(false);
      expect(existsSync(pendingRecordPath)).toBe(false);
    } finally {
      for (const s of sleepers) {
        try {
          process.kill(s.pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
