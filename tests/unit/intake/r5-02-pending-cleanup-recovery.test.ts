// R5-02 Canon TDD tests (A1 C2 / A2 Imp-2: C7-INT-02 steps 5-6, R44b):
// 1. active-precheck and pending-cleanup records persist launcher_pid, launcher_start_time, pgid,
//    env_tag, AND snapshot_parent (including on the normal host runner failure path).
// 2. reconcilePendingPrecheckCleanups(dataDir, ops) reads persisted records, verifies process
//    identity before signaling, terminates surviving tagged descendants, removes retained
//    snapshot_parent ONLY after confirmed_empty, and unlinks both record files.
// 3. When reconciliation remains alive_found or unverified, snapshot_parent and records are NOT
//    deleted, and runLocalCi blocks new prechecks before reset/spawn/submit (0 exec, 0 Goals).
// 4. When stale records refer to an already-dead precheck, runLocalCi startup recovery cleans up
//    snapshot_parent + records automatically and proceeds normally.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import { CommandRunnerFactory, removeReadOnlyTree, runLocalCi } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

const REPO_ROOT = resolve(process.cwd());
const NODE_BIN = (process as unknown as { execPath: string }).execPath;

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

describe("R5-02 pending-cleanup & active-precheck persistence fields and startup recovery loop", () => {
  it("A1 C2 / A2 Imp-2: host runner cleanup_unconfirmed persists launcher_pid, launcher_start_time, pgid, env_tag, and snapshot_parent in both active-precheck and pending-cleanup", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-02-fields-"));
    const dataDir = join(tmp, "data");
    let retainedSnapParent: string | null = null;

    try {
      const runner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanRunIdDescendants: () => ({ status: "unverified", reason: "simulated_scan_blocked" }),
          maxWaitMs: 60,
          pollMs: 15,
        },
      }).port;

      let submitted = 0;
      let errOut = "";
      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });

      expect(exitCode, `stderr=${errOut}`).toBe(2);
      expect(submitted).toBe(0);

      const pendingDir = join(dataDir, "cli", "pending-cleanup");
      const activeDir = join(dataDir, "cli", "active-precheck");
      const pendingFiles = readdirSync(pendingDir).filter((f) => f.endsWith(".json"));
      const activeFiles = readdirSync(activeDir).filter((f) => f.endsWith(".json"));
      expect(pendingFiles.length).toBe(1);
      expect(activeFiles.length).toBe(1);

      const pendingRec = JSON.parse(readFileSync(join(pendingDir, pendingFiles[0]!), "utf8")) as Record<string, unknown>;
      const activeRec = JSON.parse(readFileSync(join(activeDir, activeFiles[0]!), "utf8")) as Record<string, unknown>;

      for (const [label, rec] of [
        ["pending-cleanup", pendingRec],
        ["active-precheck", activeRec],
      ] as const) {
        expect(typeof rec["run_id"], `${label}.run_id`).toBe("string");
        expect(typeof rec["pgid"], `${label}.pgid`).toBe("number");
        expect(typeof rec["launcher_pid"], `${label}.launcher_pid`).toBe("number");
        expect(typeof rec["launcher_start_time"], `${label}.launcher_start_time`).toBe("string");
        expect((rec["launcher_start_time"] as string).length, `${label}.launcher_start_time non-empty`).toBeGreaterThan(0);
        expect(rec["env_tag"], `${label}.env_tag`).toBe(`CIMEDIC_PRECHECK_RUN_ID=${String(rec["run_id"])}`);
        expect(typeof rec["snapshot_parent"], `${label}.snapshot_parent`).toBe("string");
        expect(existsSync(rec["snapshot_parent"] as string), `${label}.snapshot_parent retained on disk`).toBe(true);
      }
      retainedSnapParent = pendingRec["snapshot_parent"] as string;
    } finally {
      if (retainedSnapParent && existsSync(retainedSnapParent)) {
        removeReadOnlyTree(retainedSnapParent);
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C2 / A2 Imp-2: reconcilePendingPrecheckCleanups reaps real lingering tagged process, removes snapshot_parent, and unlinks both records", async () => {
    const reconcileFn = (intake as Record<string, unknown>)["reconcilePendingPrecheckCleanups"] as
      | ((dataDir: string, ops?: Record<string, unknown>) => Promise<{ ok: boolean; recovered: string[]; blocked: Array<{ reason: string }> }>)
      | undefined;
    expect(typeof reconcileFn, "reconcilePendingPrecheckCleanups must be exported from src/intake/index.ts").toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-02-reconcile-"));
    const dataDir = join(tmp, "data");
    const runId = `pre_r5_02_live_${Date.now()}`;
    const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
    const snapCopy = join(snapParent, "copy");
    mkdirSync(snapCopy, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(snapParent, ".cimedic-snapshot.json"),
      JSON.stringify({ run_id: runId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
      { mode: 0o600 },
    );
    writeFileSync(join(snapCopy, "file.txt"), "frozen");
    chmodSync(join(snapCopy, "file.txt"), 0o400);
    chmodSync(snapCopy, 0o500);
    const sleeper = spawn(NODE_BIN, ["-e", 'process.stdout.write("R"); setTimeout(() => {}, 20000);'], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", CIMEDIC_PRECHECK_RUN_ID: runId },
    });
    await new Promise<void>((r) => sleeper.stdout!.once("data", () => r()));

    try {
      const pendingDir = join(dataDir, "cli", "pending-cleanup");
      const activeDir = join(dataDir, "cli", "active-precheck");
      mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
      mkdirSync(activeDir, { recursive: true, mode: 0o700 });

      const rec = {
        run_id: runId,
        pgid: sleeper.pid,
        launcher_pid: sleeper.pid,
        launcher_start_time: null,
        env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
        snapshot_parent: snapParent,
        confinement_kind: "custom",
        reason: "simulated_prior_crash",
        recorded_at: new Date().toISOString(),
      };
      writeFileSync(join(pendingDir, `pg-${sleeper.pid}-${runId}.json`), JSON.stringify(rec), { mode: 0o600 });
      writeFileSync(join(activeDir, `${runId}.json`), JSON.stringify(rec), { mode: 0o600 });
      writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });

      const res = await reconcileFn!(dataDir);
      expect(res.ok).toBe(true);
      expect(res.recovered).toContain(runId);
      expect(res.blocked).toEqual([]);
      // Lingering tagged process MUST be dead!
      expect(isPidAlive(sleeper.pid!)).toBe(false);
      // Retained read-only snapshot_parent MUST be cleaned up!
      expect(existsSync(snapParent)).toBe(false);
      // Both pending-cleanup and active-precheck records MUST be unlinked!
      expect(readdirSync(pendingDir)).toEqual([]);
      expect(readdirSync(activeDir)).toEqual([]);
    } finally {
      if (sleeper.pid) {
        try {
          process.kill(sleeper.pid, "SIGKILL");
        } catch {
          // already reaped
        }
      }
      if (existsSync(snapParent)) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1 C2 / A2 Imp-2: unresolved/unverified pending cleanup preserves snapshot_parent & records and blocks subsequent runLocalCi before reset/exec/submit; resolved stale record unblocks next runLocalCi", async () => {
    const reconcileFn = (intake as Record<string, unknown>)["reconcilePendingPrecheckCleanups"] as
      | ((dataDir: string, ops?: Record<string, unknown>) => Promise<{ ok: boolean; recovered: string[]; blocked: Array<{ reason: string }> }>)
      | undefined;
    expect(typeof reconcileFn, "reconcilePendingPrecheckCleanups must be exported").toBe("function");

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-02-block-"));
    const dataDir = join(tmp, "data");
    const runId = `pre_r5_02_blocked_${Date.now()}`;
    const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
    mkdirSync(join(snapParent, "copy"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(snapParent, ".cimedic-snapshot.json"),
      JSON.stringify({ run_id: runId, pgid: 999991, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}` }),
      { mode: 0o600 },
    );
    const pendingDir = join(dataDir, "cli", "pending-cleanup");
    const activeDir = join(dataDir, "cli", "active-precheck");
    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
    mkdirSync(activeDir, { recursive: true, mode: 0o700 });

    const rec = {
      run_id: runId,
      pgid: 999991,
      launcher_pid: 999991,
      launcher_start_time: "12345.6789",
      env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
      snapshot_parent: snapParent,
      confinement_kind: "custom",
      reason: "prior_unconfirmed",
      recorded_at: new Date().toISOString(),
    };
    const pendingPath = join(pendingDir, `pg-999991-${runId}.json`);
    const activePath = join(activeDir, `${runId}.json`);
    writeFileSync(pendingPath, JSON.stringify(rec), { mode: 0o600 });
    writeFileSync(activePath, JSON.stringify(rec), { mode: 0o600 });
    writeFileSync(join(activeDir, `${runId}.scope`), "", { mode: 0o600 });

    try {
      // 1. When recovery scan is unverified: snapshot_parent & records MUST survive, and runLocalCi MUST refuse!
      let runnerCalled = 0;
      let submitted = 0;
      let errOut = "";
      const fakeRunner = CommandRunnerFactory.create("fake", {
        run: async () => {
          runnerCalled += 1;
          return { status: "exited", exitCode: 1, output: "not ok 1\n# fail 1\n" };
        },
      }).port;

      const blockedExit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: fakeRunner,
        reconcileOps: {
          signalGroup: () => undefined,
          scanRunIdDescendants: () => ({ status: "unverified", reason: "scan_denied_on_startup" }),
          maxWaitMs: 50,
          pollMs: 10,
        },
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      } as Record<string, unknown> as Parameters<typeof runLocalCi>[1]);

      expect(blockedExit, `stderr=${errOut}`).toBe(2);
      expect(runnerCalled).toBe(0);
      expect(submitted).toBe(0);
      expect(errOut.toLowerCase()).toMatch(/pending.*cleanup|unresolved/);
      // MUST NOT delete snapshot_parent or records when unverified!
      expect(existsSync(snapParent)).toBe(true);
      expect(existsSync(pendingPath)).toBe(true);
      expect(existsSync(activePath)).toBe(true);

      // 2. When the dead/stale precheck IS confirmed empty at startup: runLocalCi automatically cleans up
      //    snapshot_parent + stale records and proceeds with the new precheck!
      let submitted2 = 0;
      let errOut2 = "";
      const okExit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: fakeRunner,
        submitGoal: async () => {
          submitted2 += 1;
          return { created: true, goalId: "g_01JD00000000000000000000R5" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut2 += s;
        },
      });

      expect(okExit, `stderr=${errOut2}`).toBe(0);
      expect(runnerCalled).toBe(1);
      expect(submitted2).toBe(1);
      expect(existsSync(snapParent)).toBe(false);
      expect(existsSync(pendingPath)).toBe(false);
      expect(existsSync(activePath)).toBe(false);
    } finally {
      if (existsSync(snapParent)) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
