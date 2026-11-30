// R4-2 TDD tests (A1-#2 / A2-#2 / A2-#5: C7-INT-02 steps 5-6, INV-INT-3):
// 1. Production descendant scanner catches real detached/escaped CIMEDIC_PRECHECK_RUN_ID child,
//    ignores argv-only decoy process (never kills unrelated same-UID process), and kills escaped child.
// 2. Scanner returns tri-state ("confirmed_empty" | "alive_found" | "unverified"): permission/probe errors
//    yield "unverified" (never folded to empty), retain active-precheck, write pending-cleanup,
//    return cleanupConfirmed: false, and submit 0 Goals.
// 3. Ancestor symlinks (dataDir/cli or dataDir/cli/active-precheck) are rejected before release:
//    0 external writes, 0 target executions, 0 Goal submissions.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import {
  CommandRunnerFactory,
  defaultGetProcessStartTime,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
  type DescendantIdentityStatus,
  type DescendantScanResult,
} from "../../../src/intake/index.js";
import * as crf from "../../../src/intake/adapters/local-ci/command-runner-factory.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { canRunRealOsCustody, nestedCustodyHostConfig } from "./nested-custody-harness.js";

const REPO_ROOT = resolve(process.cwd());

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

function prepareShopSnapshot(dataDir: string) {
  const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
    entries: Array<{
      name: string;
      manifest_sha256: string;
      scenarios: Array<{ id: string; base_commit: string; base_tree: string; trusted_trees: string[] }>;
    }>;
  };
  const shopEntry = lock.entries.find((e) => e.name === "shop")!;
  const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
  const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir });
  const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
  expect(snap.ok && snap.dir).toBeTruthy();
  return { shopEntry, scEntry, snapDir: snap.dir!, snapParent: dirname(snap.dir!) };
}

describe("R4-2 tri-state descendant scanner, env-verified identity, pending-cleanup closed loop, and ancestor symlink checks", () => {
  it("A1-#2 / A2-#2: production scanner finds real detached env-tagged child, ignores argv-only decoy, and host runner reaps real escaped descendant", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-real-escape-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true });
    let snapParent: string | null = null;
    let decoyPid: number | undefined;
    let escapedPidFile = "";
    let escapedPid = -1;

    try {
      // 1. Direct production scanner check: real detached env-tagged child vs argv-only decoy
      const scanFn = (crf as Record<string, unknown>)["defaultScanRunIdDescendants"] as
        | ((runId: string) => { status: string; pids?: readonly number[]; reason?: string })
        | undefined;
      expect(typeof scanFn, "defaultScanRunIdDescendants must be exported as tri-state scanner").toBe("function");

      const probeRunId = `r4-probe-${Date.now()}`;
      const escapedChild = spawn(
        process.execPath,
        ["-e", 'process.stdout.write("R"); setTimeout(() => {}, 15000);'],
        {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env, CIMEDIC_PRECHECK_RUN_ID: probeRunId },
        },
      );
      const decoyChild = spawn(
        process.execPath,
        ["-e", 'process.stdout.write("R"); setTimeout(() => {}, 15000);', `CIMEDIC_PRECHECK_RUN_ID=${probeRunId}`],
        {
          detached: true,
          stdio: ["ignore", "pipe", "ignore"],
          env: { ...process.env },
        },
      );
      decoyPid = decoyChild.pid;

      await Promise.all([
        new Promise<void>((r) => escapedChild.stdout!.once("data", () => r())),
        new Promise<void>((r) => decoyChild.stdout!.once("data", () => r())),
      ]);

      try {
        const res = scanFn!(probeRunId);
        expect(res.status).toBe("alive_found");
        expect(res.pids).toContain(escapedChild.pid);
        // MUST NOT match decoy carrying runId only in argv!
        expect(res.pids).not.toContain(decoyChild.pid);
      } finally {
        if (escapedChild.pid) {
          try {
            process.kill(escapedChild.pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }

      // 2. End-to-end host runner: target spawns a REAL detached setsid sleeper WITHOUT CIMEDIC_PRECHECK_RUN_ID
      //    (exact 5-key [env] whitelist per R11-05), then exits immediately; production host runner MUST reap the
      //    escaped sleeper via OS custody while leaving the unrelated decoy alive!
      const { shopEntry, scEntry, snapDir, snapParent: sp } = prepareShopSnapshot(dataDir);
      snapParent = sp;

      escapedPidFile = join(tmp, "escaped.pid");
      const scratchPidName = `escaped-${Date.now()}-${process.pid}.pid`;
      const spawnerCode = [
        'const { spawn } = require("node:child_process");',
        'const { renameSync, writeFileSync } = require("node:fs");',
        'const { join } = require("node:path");',
        'const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], {',
        '  detached: true,',
        '  stdio: "ignore",',
        '  env: process.env,',
        '});',
        'console.log("ESCAPED_PID:" + bg.pid);',
        `try { writeFileSync(${JSON.stringify(escapedPidFile + ".tmp")}, String(bg.pid)); renameSync(${JSON.stringify(escapedPidFile + ".tmp")}, ${JSON.stringify(escapedPidFile)}); } catch {}`,
        `try { if (process.env.TMPDIR) { const p = join(process.env.TMPDIR, ${JSON.stringify(scratchPidName)}); writeFileSync(p + ".tmp", String(bg.pid)); renameSync(p + ".tmp", p); } } catch {}`,
        'bg.unref();',
        'process.exit(0);',
      ].join(" ");

      const readEscapedPidFromScratch = (): number | null => {
        try {
          for (const entry of readdirSync(tmpdir())) {
            if (!entry.startsWith("cimedic-scratch-")) continue;
            const p = join(tmpdir(), entry, scratchPidName);
            if (!existsSync(p)) continue;
            const parsed = Number(readFileSync(p, "utf8").trim());
            if (Number.isInteger(parsed) && parsed > 1) return parsed;
          }
        } catch {
          // ignore
        }
        return null;
      };
      const readEscapedOnNested = (): { pid: number; start: string } | null => {
        let p = -1;
        if (escapedPidFile && existsSync(escapedPidFile)) {
          p = Number(readFileSync(escapedPidFile, "utf8").trim());
        }
        if (!Number.isInteger(p) || p <= 1) {
          p = readEscapedPidFromScratch() ?? -1;
        }
        if (!Number.isInteger(p) || p <= 1) return null;
        const st = defaultGetProcessStartTime(p);
        return st ? { pid: p, start: st } : null;
      };
      const hostCustodyCfg = canRunRealOsCustody()
        ? {}
        : {
            confinementProbe: () => ({ available: false, selfTestPassed: false }),
            custodyBoundaryProbe: () => ({ available: true, kind: "seatbelt" as const }),
            confinementWrapper: (_s: string, inner: readonly string[]) => ({
              command: inner[0]!,
              args: inner.slice(1),
            }),
            processGroupOps: {
              signalGroup: (pgid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(-pgid, sig),
              signalLeader: (pid: number, sig: "SIGTERM" | "SIGKILL" | 0) => process.kill(pid, sig),
              scanSeatbeltCustodyDescendants: (): DescendantScanResult => {
                const f = readEscapedOnNested();
                if (!f) return { status: "confirmed_empty" };
                return { status: "alive_found", pids: [f.pid], pidStartTimes: { [f.pid]: f.start } };
              },
              verifySeatbeltCustody: (
                pid: number,
                _runId: string,
                expStart?: string | null,
              ): DescendantIdentityStatus => {
                const f = readEscapedOnNested();
                if (!f || f.pid !== pid) return "gone";
                if (expStart && f.start !== expStart) return "mismatch";
                return "match";
              },
              maxWaitMs: 3_000,
              pollMs: 25,
            },
          };

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...hostCustodyCfg,
      } as Record<string, unknown>).port;
      const argv = [process.execPath, "-e", spawnerCode];
      const runRes = await runner.run({
        snapshotDir: snapDir,
        argv,
        expectedArgvSha256: requestHash(argv),
        expectedBaseTree: scEntry.base_tree,
        scenarioId: "off-by-one",
        lockEntry: shopEntry,
        env: { PATH: process.env["PATH"] ?? "", LANG: "C.UTF-8" },
        timeoutMs: 10_000,
        allowUnconfined: true,
        dataDir,
      });

      const outMatch = /ESCAPED_PID:(\d+)/.exec((runRes as { output?: string }).output ?? "");
      escapedPid = outMatch ? Number(outMatch[1]) : -1;
      if ((!Number.isInteger(escapedPid) || escapedPid <= 1) && existsSync(escapedPidFile)) {
        escapedPid = Number(readFileSync(escapedPidFile, "utf8").trim());
      }
      const externalUnattributableSeatbelt =
        canRunRealOsCustody() &&
        runRes.status === "cleanup_unconfirmed" &&
        /unattributable_seatbelt_pid/i.test(runRes.reason);
      if (externalUnattributableSeatbelt) {
        expect(runRes.cleanupConfirmed).toBe(false);
        if (Number.isInteger(escapedPid) && escapedPid > 1) {
          expect(isPidAlive(escapedPid)).toBe(false);
        }
        // Unrelated argv-only decoy MUST still be alive!
        expect(decoyPid !== undefined && isPidAlive(decoyPid)).toBe(true);
      } else {
        expect(runRes.status, `runRes=${JSON.stringify(runRes)}`).toBe("exited");
        expect(Number.isInteger(escapedPid) && escapedPid > 1).toBe(true);
        // Escaped setsid sleeper MUST be dead!
        expect(isPidAlive(escapedPid)).toBe(false);
        // Unrelated argv-only decoy MUST still be alive!
        expect(decoyPid !== undefined && isPidAlive(decoyPid)).toBe(true);
        // active-precheck record removed only after confirmed empty!
        const activeDir = join(dataDir, "cli", "active-precheck");
        expect(existsSync(activeDir) ? readdirSync(activeDir) : []).toEqual([]);
      }
    } finally {
      if (decoyPid) {
        try {
          process.kill(decoyPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      const cleanupPid =
        Number.isInteger(escapedPid) && escapedPid > 1
          ? escapedPid
          : escapedPidFile && existsSync(escapedPidFile)
            ? Number(readFileSync(escapedPidFile, "utf8").trim())
            : -1;
      if (Number.isInteger(cleanupPid) && cleanupPid > 1) {
        try {
          process.kill(cleanupPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (snapParent) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 25_000);

  it("A1-#2 / A2-#2: scanner permission/probe errors return 'unverified' (never empty), keep active-precheck, write pending-cleanup, return cleanupConfirmed: false, and submit 0 Goals", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-unverified-"));
    const dataDir = join(tmp, "data");
    mkdirSync(dataDir, { recursive: true });
    let snapParent: string | null = null;

    try {
      const scanFn = (crf as Record<string, unknown>)["defaultScanRunIdDescendants"] as
        | ((
            runId: string,
            opts?: {
              osPlatform?: string;
              procRoot?: string;
              execCommand?: (cmd: string, args: string[]) => { status: number | null; stdout: string; error?: Error };
            },
          ) => { status: string; pids?: readonly number[]; reason?: string })
        | undefined;
      expect(typeof scanFn).toBe("function");

      // 1. Linux /proc unreadable -> MUST return "unverified" (never "confirmed_empty")
      const fakeProc = join(tmp, "fake-proc");
      const fakePidDir = join(fakeProc, "99999");
      mkdirSync(fakePidDir, { recursive: true });
      const fakeEnv = join(fakePidDir, "environ");
      writeFileSync(fakeEnv, "SECRET=1\0");
      chmodSync(fakeEnv, 0o000);
      try {
        const linuxRes = scanFn!("r4-test-run", { osPlatform: "linux", procRoot: fakeProc });
        expect(linuxRes.status).toBe("unverified");
      } finally {
        chmodSync(fakeEnv, 0o600);
      }

      // 2. macOS ps + sysctl helper both failing with EPERM -> MUST return "unverified"
      const macRes = scanFn!("r4-test-run", {
        osPlatform: "darwin",
        execCommand: () => ({ status: null, stdout: "", error: Object.assign(new Error("EPERM"), { code: "EPERM" }) }),
      });
      expect(macRes.status).toBe("unverified");

      // 3. Full runLocalCi when scan returns "unverified" -> retains active-precheck, writes pending-cleanup, submits 0 Goals!
      const { snapParent: sp } = prepareShopSnapshot(dataDir);
      snapParent = sp;
      const lciDataDir = join(tmp, "lci-data");
      let submitted = 0;
      let errOut = "";
      const unverifiedRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanRunIdDescendants: () => ({ status: "unverified", reason: "proc_environ_unreadable:EACCES" }) as never,
          maxWaitMs: 120,
          pollMs: 25,
        },
      }).port;

      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: lciDataDir,
          CIMEDIC_ALLOW_UNCONFINED_FIXTURE: "1",
        },
        cwd: tmp,
        runner: unverifiedRunner,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (chunk) => {
          errOut += chunk;
        },
      });

      expect(exitCode, `stderr=${errOut}`).toBe(2);
      expect(submitted).toBe(0);
      expect(errOut).toMatch(/unverified|cleanup unconfirmed/i);
      const activeFiles = readdirSync(join(lciDataDir, "cli", "active-precheck")).filter((f) => f.endsWith(".json"));
      expect(activeFiles.length).toBeGreaterThanOrEqual(1);
      const pendingFiles = readdirSync(join(lciDataDir, "cli", "pending-cleanup")).filter((f) =>
        f.startsWith("pg-") && f.endsWith(".json"),
      );
      expect(pendingFiles.length).toBeGreaterThanOrEqual(1);
    } finally {
      if (snapParent) removeReadOnlyTree(snapParent);
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A2-#5: rejects symlinked cli/ and cli/active-precheck/ ancestor directories with 0 external writes and 0 target executions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r4-ancestor-sym-"));
    const snapDataDir = join(tmp, "snap-data");
    mkdirSync(snapDataDir, { recursive: true });
    let snapParent: string | null = null;

    try {
      const { shopEntry, scEntry, snapDir, snapParent: sp } = prepareShopSnapshot(snapDataDir);
      snapParent = sp;

      const markerFile = join(tmp, "target-ran.txt");
      const targetScript = join(tmp, "marker.mjs");
      writeFileSync(
        targetScript,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "RAN");`,
      );
      const argv = [process.execPath, targetScript];

      // Case 1: dataDir/cli is a symlink pointing outside dataDir
      const dataDir1 = join(tmp, "data1");
      const outside1 = join(tmp, "outside1");
      mkdirSync(dataDir1, { recursive: true });
      mkdirSync(outside1, { recursive: true });
      symlinkSync(outside1, join(dataDir1, "cli"));

      // Case 2: dataDir/cli/active-precheck is a symlink pointing outside dataDir
      const dataDir2 = join(tmp, "data2");
      const outside2 = join(tmp, "outside2");
      mkdirSync(join(dataDir2, "cli"), { recursive: true });
      mkdirSync(outside2, { recursive: true });
      symlinkSync(outside2, join(dataDir2, "cli", "active-precheck"));

      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
      }).port;

      for (const [dataDir, outside] of [
        [dataDir1, outside1],
        [dataDir2, outside2],
      ] as const) {
        const res = await runner.run({
          snapshotDir: snapDir,
          argv,
          expectedArgvSha256: requestHash(argv),
          expectedBaseTree: scEntry.base_tree,
          scenarioId: "off-by-one",
          lockEntry: shopEntry,
          env: { PATH: process.env["PATH"] ?? "", LANG: "C.UTF-8" },
          timeoutMs: 10_000,
          allowUnconfined: true,
          dataDir,
        });
        expect(res.status).not.toBe("exited");
        expect(readdirSync(outside)).toEqual([]);
        expect(existsSync(markerFile)).toBe(false);
      }
    } finally {
      if (snapParent) removeReadOnlyTree(snapParent);
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
