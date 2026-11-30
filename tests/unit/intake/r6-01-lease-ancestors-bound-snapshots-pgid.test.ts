// R6-01 Canon TDD tests (A1-C1/A2-1, A1-C2/A2-3, A1-C3/A2-2: C7-INT-02 steps 5-6, C7-FIX-02a [concurrent], R44b):
// 1. Full dataDir ancestor symlink check runs BEFORE any recovery read, signal, or deletion in runLocalCi & reconcile.
// 2. OS flock(LOCK_EX) supervisor lease + supervisor_pid/start_time lets two concurrent CLIs share dataDir safely
//    (sibling untouched), while crashing/SIGKILLing supervisor #1 allows CLI #2 to reap the orphan cleanly.
// 3. Precheck snapshots are bound under <dataDir>/cli/precheck-snapshots/<runId>/ with .cimedic-snapshot.json;
//    unbound /tmp paths, mismatched markers, and conflicting cross-record references fail closed with 0 deletions.
// 4. Independent kernel PGID emptiness + member inspection: untagged child surviving in original pgid fails closed
//    preserving snapshot & record; reused unrelated PGID receives 0 signals; escaped setsid tagged descendant is
//    reaped individually without blind -pgid signaling.
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandRunnerFactory,
  defaultGetProcessStartTime,
  reconcilePendingPrecheckCleanups,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { requestHash, snapshotWorkCopy } from "../../../src/shared-kernel/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { canRunRealOsCustody, nestedCustodyHostConfig } from "./nested-custody-harness.js";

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

function seedBoundSnapshot(dataDir: string, runId: string, markerRunId = runId): string {
  const snapParent = join(dataDir, "cli", "precheck-snapshots", runId);
  const copyDir = join(snapParent, "copy");
  mkdirSync(copyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(copyDir, "f.txt"), "data");
  chmodSync(join(copyDir, "f.txt"), 0o400);
  chmodSync(copyDir, 0o500);
  writeFileSync(
    join(snapParent, ".cimedic-snapshot.json"),
    JSON.stringify({ run_id: markerRunId, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${markerRunId}` }),
    { mode: 0o600 },
  );
  return snapParent;
}

describe("R6-01 supervisor lease, full ancestor validation before recovery, bound private snapshots, and PGID checks", () => {
  it("A1-C2 / A2-3: runLocalCi validates full dataDir ancestor symlink chain BEFORE recovery (0 signals, 0 deletions)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-01-anc-"));
    const outsideBase = join(tmp, "outside-base");
    const realDataDir = join(outsideBase, "data");
    const pendingDir = join(realDataDir, "cli", "pending-cleanup");
    mkdirSync(pendingDir, { recursive: true, mode: 0o700 });

    const runId = `pre_r6_01_anc_${Date.now()}`;
    const snapParent = seedBoundSnapshot(realDataDir, runId);

    const sleeper = spawn(NODE_BIN, ["-e", 'process.stdout.write("R"); setTimeout(() => {}, 20000);'], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", CIMEDIC_PRECHECK_RUN_ID: runId },
    });
    await new Promise<void>((r) => sleeper.stdout!.once("data", () => r()));

    const recPath = join(pendingDir, `pg-${sleeper.pid}-${runId}.json`);
    writeFileSync(
      recPath,
      JSON.stringify({
        run_id: runId,
        pgid: sleeper.pid,
        launcher_pid: sleeper.pid,
        launcher_start_time: defaultGetProcessStartTime(sleeper.pid!),
        env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
        snapshot_parent: snapParent,
        reason: "seeded_for_symlink_ancestor_test",
        recorded_at: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );

    // Symlinked parent directory pointing to outsideBase!
    const symParent = join(tmp, "sym-parent");
    symlinkSync(outsideBase, symParent);
    const symlinkedDataDir = join(symParent, "data");

    let submitted = 0;
    let errOut = "";
    try {
      const code = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: symlinkedDataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });

      expect(code, `stderr=${errOut}`).toBe(2);
      expect(submitted).toBe(0);
      // MUST have sent 0 signals to sleeper and deleted 0 records/snapshots!
      expect(isPidAlive(sleeper.pid!), "sleeper must NOT be signaled through symlinked dataDir ancestor").toBe(true);
      expect(existsSync(recPath), "pending-cleanup record must NOT be deleted").toBe(true);
      expect(existsSync(snapParent), "snapshot must NOT be deleted").toBe(true);
    } finally {
      if (sleeper.pid) {
        try {
          process.kill(-sleeper.pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (existsSync(snapParent)) removeReadOnlyTree(snapParent);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1-C1 / A2-1: two independent CLIs sharing dataDir coexist safely via OS flock lease; crashing supervisor #1 lets CLI #2 reap orphan", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-01-lease-"));
    const sharedDataDir = join(tmp, "shared-data");
    mkdirSync(sharedDataDir, { recursive: true, mode: 0o700 });

    const readyFile = join(tmp, "cli1.ready");
    const releaseFile = join(tmp, "cli1.release");
    const doneFile = join(tmp, "cli1.done");
    const helperDriver = join(tmp, "run-cli1.mjs");

    // Independent OS process running real host CommandRunner with a long-lived target waiting on releaseFile
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
      entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
    };
    const shopEntry = lock.entries.find((e) => e.name === "shop")!;
    const scEntry = shopEntry.scenarios.find((s) => s.id === "off-by-one")!;
    const wc = resetFixture("shop", "off-by-one", { repoRoot: getSharedIssuedFixtureRepoRoot(), dataDir: sharedDataDir });
    const snap = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
    expect(snap.ok && snap.dir).toBeTruthy();

    const runId1 = `pre_r6_01_sib1_${Date.now()}`;
    const snapParent1 = join(sharedDataDir, "cli", "precheck-snapshots", runId1);
    mkdirSync(snapParent1, { recursive: true, mode: 0o700 });
    const boundCopy1 = join(snapParent1, "copy");
    const { renameSync } = await import("node:fs");
    chmodSync(snap.dir!, 0o700);
    renameSync(snap.dir!, boundCopy1);
    chmodSync(boundCopy1, 0o500);
    writeFileSync(
      join(snapParent1, ".cimedic-snapshot.json"),
      JSON.stringify({ run_id: runId1, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId1}` }),
      { mode: 0o600 },
    );

    const cli1InlineScript = `const { existsSync } = require("node:fs"); const end = Date.now() + 15000; const t = setInterval(() => { if (existsSync(${JSON.stringify(releaseFile)}) || Date.now() >= end) { clearInterval(t); process.exit(1); } }, 25);`;

    writeFileSync(
      helperDriver,
      [
        'import { renameSync, writeFileSync } from "node:fs";',
        'import { register } from "node:module";',
        'import { pathToFileURL } from "node:url";',
        `await register(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}, pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href);`,
        `const { CommandRunnerFactory } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/intake/index.ts"))}).href);`,
        `const { requestHash } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/shared-kernel/index.ts"))}).href);`,
        `const argv = [${JSON.stringify(NODE_BIN)}, "-e", ${JSON.stringify(cli1InlineScript)}];`,
        `const custodyOpts = ${canRunRealOsCustody() ? "{}" : `{ custodyBoundaryProbe: () => ({ available: true, kind: "custom" }), confinementWrapper: (_s, inner) => ({ command: inner[0], args: inner.slice(1) }) }`};`,
        `const runner = CommandRunnerFactory.create("host", {`,
        `  allowUnconfined: true,`,
        `  timeoutMs: 20000,`,
        `  ...custodyOpts,`,
        `  processGroupOps: {`,
        `    signalGroup: (pgid, sig) => process.kill(-pgid, sig),`,
        `    signalLeader: (pid, sig) => process.kill(pid, sig),`,
        `    scanSeatbeltCustodyDescendants: () => ({ status: "confirmed_empty" }),`,
        `    scanRunIdDescendants: () => ({ status: "confirmed_empty" }),`,
        `  },`,
        `}).port;`,
        `const res = await runner.run({`,
        `  snapshotDir: ${JSON.stringify(boundCopy1)},`,
        `  snapshotParent: ${JSON.stringify(snapParent1)},`,
        `  precheckRunId: ${JSON.stringify(runId1)},`,
        `  argv,`,
        `  expectedArgvSha256: requestHash(argv),`,
        `  expectedBaseTree: ${JSON.stringify(scEntry.base_tree)},`,
        `  scenarioId: "off-by-one",`,
        `  lockEntry: ${JSON.stringify(shopEntry)},`,
        `  timeoutMs: 20000,`,
        `  dataDir: ${JSON.stringify(sharedDataDir)},`,
        `  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" },`,
        `  allowUnconfined: true,`,
        `  onExecStarted: (pid) => {`,
        `    if (typeof pid === "number" && pid > 1) {`,
        `      writeFileSync(${JSON.stringify(readyFile + ".tmp")}, String(pid));`,
        `      renameSync(${JSON.stringify(readyFile + ".tmp")}, ${JSON.stringify(readyFile)});`,
        `    }`,
        `  },`,
        `});`,
        `if (res.status === "exited") { writeFileSync(${JSON.stringify(doneFile)}, "OK"); }`,
        `process.stdout.write("RES:" + res.status + "\\n");`,
      ].join("\n"),
    );

    const cli1 = spawn(NODE_BIN, [helperDriver], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_ENV: "test" },
    });
    let cli1Out = "";
    cli1.stdout!.on("data", (c: Buffer) => {
      cli1Out += c.toString("utf8");
    });

    let cli3: ReturnType<typeof spawn> | null = null;
    let orphanChildPid: number | null = null;
    try {
      // Wait for CLI #1 target to be actively running (atomic readyFile -> valid pid > 1)
      const waitDeadline = Date.now() + 15_000;
      let cli1TargetPid = -1;
      while (Date.now() < waitDeadline) {
        if (existsSync(readyFile)) {
          const parsed = Number(readFileSync(readyFile, "utf8").trim());
          if (Number.isInteger(parsed) && parsed > 1) {
            cli1TargetPid = parsed;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(cli1TargetPid, "CLI #1 must reach running target with valid pid > 1").toBeGreaterThan(1);

      // Active precheck record MUST have supervisor_pid, supervisor_start_time, and .lock file!
      const activeJsonPath = join(sharedDataDir, "cli", "active-precheck", `${runId1}.json`);
      const activeLockPath = join(sharedDataDir, "cli", "active-precheck", `${runId1}.lock`);
      expect(existsSync(activeJsonPath)).toBe(true);
      expect(existsSync(activeLockPath)).toBe(true);
      const activeRec = JSON.parse(readFileSync(activeJsonPath, "utf8")) as Record<string, unknown>;
      expect(activeRec["supervisor_pid"]).toBe(cli1.pid);
      expect(typeof activeRec["supervisor_start_time"]).toBe("string");

      // Part (a): CLI #2 starts concurrently on the SAME sharedDataDir -> MUST NOT kill CLI #1 or delete its snapshot!
      let cli2Submitted = 0;
      let cli2Err = "";
      const fakeRunner2 = CommandRunnerFactory.create("fake", {
        run: async () => ({ status: "exited", exitCode: 1, output: "not ok 1\n# fail 1\n" }),
      }).port;
      const cli2Exit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: sharedDataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: fakeRunner2,
        submitGoal: async () => {
          cli2Submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          cli2Err += s;
        },
      });

      expect(cli2Exit, `cli2 stderr=${cli2Err}`).toBe(0);
      expect(cli2Submitted).toBe(1);
      // CLI #1 target, active record, and bound snapshot MUST ALL STILL BE ALIVE & INTACT!
      expect(isPidAlive(cli1TargetPid), "concurrent CLI #2 MUST NOT kill active sibling CLI #1").toBe(true);
      expect(existsSync(activeJsonPath), "concurrent CLI #2 MUST NOT delete sibling active record").toBe(true);
      expect(existsSync(snapParent1), "concurrent CLI #2 MUST NOT delete sibling snapshot").toBe(true);

      // Release CLI #1 cleanly and verify it finishes normally!
      writeFileSync(releaseFile, "GO");
      await new Promise<void>((r) => cli1.once("exit", () => r()));
      expect(cli1Out).toContain("RES:exited");
      expect(existsSync(doneFile)).toBe(true);
      expect(existsSync(activeJsonPath)).toBe(false);
      expect(existsSync(activeLockPath)).toBe(false);
      removeReadOnlyTree(snapParent1);

      // Part (b): Now simulate crashing supervisor CLI #3 via SIGKILL while its launcher/child is still running!
      const runId3 = `pre_r6_01_crash_${Date.now()}`;
      const snapParent3 = join(sharedDataDir, "cli", "precheck-snapshots", runId3);
      mkdirSync(snapParent3, { recursive: true, mode: 0o700 });
      const snap3 = snapshotWorkCopy(wc.path, shopEntry, "off-by-one", "base");
      const boundCopy3 = join(snapParent3, "copy");
      chmodSync(snap3.dir!, 0o700);
      renameSync(snap3.dir!, boundCopy3);
      chmodSync(boundCopy3, 0o500);
      writeFileSync(
        join(snapParent3, ".cimedic-snapshot.json"),
        JSON.stringify({ run_id: runId3, pgid: null, env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId3}` }),
        { mode: 0o600 },
      );

      const ready3 = join(tmp, "cli3.ready");
      const driver3 = join(tmp, "run-cli3.mjs");
      writeFileSync(
        driver3,
        [
          'import { renameSync, writeFileSync } from "node:fs";',
          'import { register } from "node:module";',
          'import { pathToFileURL } from "node:url";',
          `await register(${JSON.stringify(join(REPO_ROOT, "src/register-ts.mjs"))}, pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/cli-main.ts"))}).href);`,
          `const { CommandRunnerFactory } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/intake/index.ts"))}).href);`,
          `const { requestHash } = await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, "src/shared-kernel/index.ts"))}).href);`,
          `const argv = [${JSON.stringify(NODE_BIN)}, "-e", "setTimeout(() => {}, 30000)"];`,
          `const custodyOpts = ${canRunRealOsCustody() ? "{}" : `{ custodyBoundaryProbe: () => ({ available: true, kind: "custom" }), confinementWrapper: (_s, inner) => ({ command: inner[0], args: inner.slice(1) }) }`};`,
          `const runner = CommandRunnerFactory.create("host", { allowUnconfined: true, timeoutMs: 20000, ...custodyOpts }).port;`,
          `const res = await runner.run({`,
          `  snapshotDir: ${JSON.stringify(boundCopy3)},`,
          `  snapshotParent: ${JSON.stringify(snapParent3)},`,
          `  precheckRunId: ${JSON.stringify(runId3)},`,
          `  argv,`,
          `  expectedArgvSha256: requestHash(argv),`,
          `  expectedBaseTree: ${JSON.stringify(scEntry.base_tree)},`,
          `  scenarioId: "off-by-one",`,
          `  lockEntry: ${JSON.stringify(shopEntry)},`,
          `  timeoutMs: 20000,`,
          `  dataDir: ${JSON.stringify(sharedDataDir)},`,
          `  env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" },`,
          `  allowUnconfined: true,`,
          `  onExecStarted: (pid) => {`,
          `    if (typeof pid === "number" && pid > 1) {`,
          `      writeFileSync(${JSON.stringify(ready3 + ".tmp")}, String(pid));`,
          `      renameSync(${JSON.stringify(ready3 + ".tmp")}, ${JSON.stringify(ready3)});`,
          `    }`,
          `  },`,
          `});`,
          `process.stdout.write("RES:" + res.status + "\\n");`,
        ].join("\n"),
      );
      cli3 = spawn(NODE_BIN, [driver3], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NODE_ENV: "test" },
      });
      const wait3End = Date.now() + 15_000;
      while (Date.now() < wait3End) {
        if (existsSync(ready3)) {
          const parsed = Number(readFileSync(ready3, "utf8").trim());
          if (Number.isInteger(parsed) && parsed > 1) {
            orphanChildPid = parsed;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(orphanChildPid ?? -1, "CLI #3 must reach running target with valid pid > 1").toBeGreaterThan(1);

      // Abruptly crash supervisor CLI #3 with SIGKILL (kernel closes flock fd immediately while child survives!)
      cli3.kill("SIGKILL");
      cli3.stdout?.destroy();
      cli3.stderr?.destroy();
      await new Promise<void>((r) => cli3!.once("exit", () => r()));
      expect(isPidAlive(orphanChildPid), "orphan target survives supervisor crash").toBe(true);

      // Now CLI #4 reconciles the crashed supervisor's orphan cleanly!
      const recRes = await reconcilePendingPrecheckCleanups(sharedDataDir);
      expect(recRes.ok, JSON.stringify(recRes)).toBe(true);
      expect(recRes.recovered).toContain(runId3);
      // Immediately at 0ms, orphanChild MUST already be dead/non-running (startTime === null).
      expect(
        defaultGetProcessStartTime(orphanChildPid),
        "orphan target MUST already be dead immediately after reconcile returns",
      ).toBeNull();
      // Wait for init/launchd to reap the zombie slot so kill(pid, 0) returns ESRCH (headroom for concurrent load, R8-06 / A2 Imp #3).
      const reapDeadline = Date.now() + 10_000;
      while (isPidAlive(orphanChildPid) && Date.now() < reapDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(orphanChildPid), "orphan target MUST be reaped after supervisor crash").toBe(false);
      expect(existsSync(snapParent3), "orphan bound snapshot MUST be removed after confirmed cleanup").toBe(false);
      expect(existsSync(join(sharedDataDir, "cli", "active-precheck", `${runId3}.json`))).toBe(false);
      expect(existsSync(join(sharedDataDir, "cli", "active-precheck", `${runId3}.lock`))).toBe(false);
    } finally {
      try {
        cli1.kill("SIGKILL");
      } catch {
        // ignore
      }
      if (cli3) {
        try {
          cli3.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      if (orphanChildPid) {
        try {
          process.kill(orphanChildPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (existsSync(snapParent1)) removeReadOnlyTree(snapParent1);
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 45_000);

  it("A1-C2: bound snapshot checks refuse unbound /tmp snapshots, mismatched markers, and conflicting cross-record references with 0 deletions", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-01-snapbind-"));
    const foreignSnap = mkdtempSync(join(tmpdir(), "cimedic-snap-r6-foreign-"));
    try {
      // Case 1: Record points to unbound /tmp/cimedic-snap-* outside <dataDir>/cli/precheck-snapshots/ -> MUST NOT delete!
      const dataDir1 = join(tmp, "d1");
      mkdirSync(join(dataDir1, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDir1, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      const r1 = `pre_r6_01_unbound_${Date.now()}`;
      writeFileSync(join(dataDir1, "cli", "active-precheck", `${r1}.scope`), "", { mode: 0o600 });
      writeFileSync(
        join(dataDir1, "cli", "pending-cleanup", `pg-999991-${r1}.json`),
        JSON.stringify({
          run_id: r1,
          pgid: 999991,
          launcher_pid: 999991,
          launcher_start_time: "100.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${r1}`,
          snapshot_parent: foreignSnap,
        }),
      );
      const res1 = await reconcilePendingPrecheckCleanups(dataDir1, { maxWaitMs: 120, pollMs: 25 });
      expect(res1.ok).toBe(false);
      expect(existsSync(foreignSnap), "foreign /tmp snapshot must NEVER be deleted").toBe(true);

      // Case 2: Bound snapshot whose .cimedic-snapshot.json run_id mismatches record -> MUST NOT delete!
      const dataDir2 = join(tmp, "d2");
      mkdirSync(join(dataDir2, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDir2, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      const r2 = `pre_r6_01_badmark_${Date.now()}`;
      writeFileSync(join(dataDir2, "cli", "active-precheck", `${r2}.scope`), "", { mode: 0o600 });
      const snap2 = seedBoundSnapshot(dataDir2, r2, "pre_some_other_run");
      writeFileSync(
        join(dataDir2, "cli", "pending-cleanup", `pg-999992-${r2}.json`),
        JSON.stringify({
          run_id: r2,
          pgid: 999992,
          launcher_pid: 999992,
          launcher_start_time: "100.2",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${r2}`,
          snapshot_parent: snap2,
        }),
      );
      const res2 = await reconcilePendingPrecheckCleanups(dataDir2, { maxWaitMs: 120, pollMs: 25 });
      expect(res2.ok).toBe(false);
      expect(existsSync(snap2), "snapshot with mismatched .cimedic-snapshot.json must NOT be deleted").toBe(true);

      // Case 3: Two different records reference the SAME snapshot_parent -> conflict fails closed, 0 deletions!
      const dataDir3 = join(tmp, "d3");
      mkdirSync(join(dataDir3, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDir3, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      const r3a = `pre_r6_01_confA_${Date.now()}`;
      const r3b = `pre_r6_01_confB_${Date.now()}`;
      writeFileSync(join(dataDir3, "cli", "active-precheck", `${r3a}.scope`), "", { mode: 0o600 });
      writeFileSync(join(dataDir3, "cli", "active-precheck", `${r3b}.scope`), "", { mode: 0o600 });
      const snap3 = seedBoundSnapshot(dataDir3, r3a, r3a);
      writeFileSync(
        join(dataDir3, "cli", "pending-cleanup", `pg-999993-${r3a}.json`),
        JSON.stringify({
          run_id: r3a,
          pgid: 999993,
          launcher_pid: 999993,
          launcher_start_time: "100.3",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${r3a}`,
          snapshot_parent: snap3,
        }),
      );
      writeFileSync(
        join(dataDir3, "cli", "pending-cleanup", `pg-999994-${r3b}.json`),
        JSON.stringify({
          run_id: r3b,
          pgid: 999994,
          launcher_pid: 999994,
          launcher_start_time: "100.4",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${r3b}`,
          snapshot_parent: snap3,
        }),
      );
      const res3 = await reconcilePendingPrecheckCleanups(dataDir3, { maxWaitMs: 120, pollMs: 25 });
      expect(res3.ok).toBe(false);
      expect(existsSync(snap3), "conflicting snapshot referenced by two records must NOT be deleted").toBe(true);

      // Case 4: Real runLocalCi cleanup_unconfirmed stores snapshot strictly inside <dataDir>/cli/precheck-snapshots/<runId>
      const dataDir4 = join(tmp, "d4");
      const unconfirmedRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 10_000,
        ...nestedCustodyHostConfig(),
        processGroupOps: {
          signalGroup: (pgid, sig) => process.kill(-pgid, sig),
          signalLeader: (pid, sig) => process.kill(pid, sig),
          scanRunIdDescendants: () => ({ status: "unverified", reason: "test_unverified" }),
          maxWaitMs: 50,
          pollMs: 15,
        },
      }).port;
      const code4 = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: dataDir4,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: unconfirmedRunner,
        submitGoal: async () => ({ created: true, goalId: "g_never" }),
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(code4).toBe(2);
      const pFiles4 = readdirSync(join(dataDir4, "cli", "pending-cleanup")).filter((f) => f.endsWith(".json"));
      expect(pFiles4.length).toBe(1);
      const rec4 = JSON.parse(readFileSync(join(dataDir4, "cli", "pending-cleanup", pFiles4[0]!), "utf8")) as {
        run_id: string;
        snapshot_parent: string;
      };
      const expectedRoot4 = realpathSync(join(dataDir4, "cli", "precheck-snapshots"));
      expect(realpathSync(rec4.snapshot_parent)).toBe(join(expectedRoot4, rec4.run_id));
      const marker4 = JSON.parse(readFileSync(join(rec4.snapshot_parent, ".cimedic-snapshot.json"), "utf8")) as {
        run_id: string;
        env_tag: string;
      };
      expect(marker4.run_id).toBe(rec4.run_id);
      expect(marker4.env_tag).toBe(`CIMEDIC_PRECHECK_RUN_ID=${rec4.run_id}`);
      removeReadOnlyTree(rec4.snapshot_parent);
    } finally {
      if (existsSync(foreignSnap)) removeReadOnlyTree(foreignSnap);
      removeReadOnlyTree(tmp);
    }
  }, 45_000);

  it("A1-C3 / A2-2: untagged child alive in original pgid fails closed preserving snapshot/record; unrelated reused PGID gets 0 signals; escaped setsid child reaped without blind -pgid kill", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-01-pgid-"));

    // Subcase A: Real launcher starts an UNTAGGED child in the SAME pgid, then launcher exits!
    const runIdA = `pre_r6_01_untagged_${Date.now()}`;
    const dataDirA = join(tmp, "dA");
    mkdirSync(join(dataDirA, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
    mkdirSync(join(dataDirA, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dataDirA, "cli", "active-precheck", `${runIdA}.scope`), "", { mode: 0o600 });
    const snapA = seedBoundSnapshot(dataDirA, runIdA);

    const leaderA = spawn(
      NODE_BIN,
      [
        "-e",
        [
          'const { spawn } = require("node:child_process");',
          'const c = spawn(process.execPath, ["-e", "process.stdout.write(\\"U\\"); setTimeout(() => {}, 20000);"], {',
          '  stdio: ["ignore", "pipe", "ignore"],',
          '  env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },', // UNTAGGED! No CIMEDIC_PRECHECK_RUN_ID!
          "});",
          'c.stdout.once("data", () => { process.stdout.write(String(c.pid) + "\\n"); process.exit(0); });',
        ].join("\n"),
      ],
      {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", CIMEDIC_PRECHECK_RUN_ID: runIdA },
      },
    );

    const untaggedChildPid = await new Promise<number>((resolveFn) => {
      leaderA.stdout!.once("data", (buf: Buffer) => resolveFn(Number(buf.toString("utf8").trim())));
    });
    const originalPgid = leaderA.pid!;
    await new Promise<void>((r) => leaderA.once("exit", () => r()));

    // Subcase B: Real unrelated process group (simulating PGID reuse after our old launcher exited)
    const unrelatedLeader = spawn(NODE_BIN, ["-e", 'process.stdout.write("R"); setTimeout(() => {}, 20000);'], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    });
    await new Promise<void>((r) => unrelatedLeader.stdout!.once("data", () => r()));

    // Subcase C: Real escaped setsid tagged descendant
    const runIdC = `pre_r6_01_esc_${Date.now()}`;
    const escapedSetsid = spawn(NODE_BIN, ["-e", 'process.stdout.write("R"); setTimeout(() => {}, 20000);'], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", CIMEDIC_PRECHECK_RUN_ID: runIdC },
    });
    await new Promise<void>((r) => escapedSetsid.stdout!.once("data", () => r()));

    try {
      // A: Untagged child still alive in originalPgid after launcher exited -> MUST fail closed (ok: false),
      //    preserve snapshot & record, and NOT blindly kill untagged child!
      const recPathA = join(dataDirA, "cli", "pending-cleanup", `pg-${originalPgid}-${runIdA}.json`);
      writeFileSync(
        recPathA,
        JSON.stringify({
          run_id: runIdA,
          pgid: originalPgid,
          launcher_pid: originalPgid,
          launcher_start_time: "1000000000.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdA}`,
          snapshot_parent: snapA,
          confinement_kind: "custom",
        }),
      );
      const resA = await reconcilePendingPrecheckCleanups(dataDirA, { maxWaitMs: 120, pollMs: 25 });
      expect(resA.ok, `untagged member in pgid must NOT confirm empty: ${JSON.stringify(resA)}`).toBe(false);
      expect(resA.blocked[0]?.reason ?? "").not.toContain("unsafe_snapshot_parent");
      expect(resA.blocked[0]?.reason ?? "").toMatch(/pgroup_untagged_members_alive|pgroup_still_alive|pgroup_members_unverified/i);
      expect(isPidAlive(untaggedChildPid), "untagged child in pgid must NOT be blind-killed").toBe(true);
      expect(existsSync(snapA), "snapshot must be preserved when pgid still has untagged member").toBe(true);
      expect(existsSync(recPathA), "pending record must be preserved when pgid still has untagged member").toBe(true);

      // B: PGID reused by unrelated process (distinct newer startTime, untagged) -> 0 signals sent to -pgid!
      const dataDirB = join(tmp, "dB");
      mkdirSync(join(dataDirB, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDirB, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      const runIdB = `pre_r6_01_reused_${Date.now()}`;
      writeFileSync(join(dataDirB, "cli", "active-precheck", `${runIdB}.scope`), "", { mode: 0o600 });
      const snapB = seedBoundSnapshot(dataDirB, runIdB);
      writeFileSync(
        join(dataDirB, "cli", "pending-cleanup", `pg-${unrelatedLeader.pid}-${runIdB}.json`),
        JSON.stringify({
          run_id: runIdB,
          pgid: unrelatedLeader.pid,
          launcher_pid: unrelatedLeader.pid,
          launcher_start_time: "1000000000.1", // older than unrelatedLeader's real start time
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdB}`,
          snapshot_parent: snapB,
          confinement_kind: "custom",
        }),
      );
      const groupKillsB: number[] = [];
      const resB = await reconcilePendingPrecheckCleanups(dataDirB, {
        signalGroup: (pgid, sig) => {
          if (sig === "SIGKILL") groupKillsB.push(pgid);
          process.kill(-pgid, sig);
        },
        maxWaitMs: 200,
        pollMs: 25,
      });
      expect(groupKillsB, "reused unrelated PGID MUST receive 0 SIGKILLs").toEqual([]);
      expect(isPidAlive(unrelatedLeader.pid!), "unrelated leader MUST remain alive").toBe(true);
      expect(resB.ok).toBe(true);

      // C: Escaped setsid tagged descendant -> reaped via individual signalDescendant ONLY (0 blind signalGroup calls on escaped PID!)
      const dataDirC = join(tmp, "dC");
      mkdirSync(join(dataDirC, "cli", "pending-cleanup"), { recursive: true, mode: 0o700 });
      mkdirSync(join(dataDirC, "cli", "active-precheck"), { recursive: true, mode: 0o700 });
      writeFileSync(join(dataDirC, "cli", "active-precheck", `${runIdC}.scope`), "", { mode: 0o600 });
      const snapC = seedBoundSnapshot(dataDirC, runIdC);
      writeFileSync(
        join(dataDirC, "cli", "pending-cleanup", `pg-999995-${runIdC}.json`),
        JSON.stringify({
          run_id: runIdC,
          pgid: 999995,
          launcher_pid: 999995,
          launcher_start_time: "1000000000.1",
          env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runIdC}`,
          snapshot_parent: snapC,
          confinement_kind: "custom",
        }),
      );
      const groupKillsC: number[] = [];
      const descKillsC: number[] = [];
      const resC = await reconcilePendingPrecheckCleanups(dataDirC, {
        signalGroup: (pgid, sig) => {
          if (sig === "SIGKILL") groupKillsC.push(pgid);
          process.kill(-pgid, sig);
        },
        signalDescendant: (pid, sig) => {
          if (sig === "SIGKILL") descKillsC.push(pid);
          process.kill(pid, sig);
        },
        maxWaitMs: 1_500,
        pollMs: 25,
      });
      expect(resC.ok, JSON.stringify(resC)).toBe(true);
      expect(descKillsC).toContain(escapedSetsid.pid!);
      expect(groupKillsC, "MUST NOT blind-signal -escapedPid group").not.toContain(escapedSetsid.pid!);
      expect(isPidAlive(escapedSetsid.pid!)).toBe(false);
    } finally {
      if (Number.isInteger(originalPgid) && originalPgid > 1) {
        try {
          process.kill(-originalPgid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (Number.isInteger(untaggedChildPid) && untaggedChildPid > 1) {
        try {
          process.kill(untaggedChildPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (unrelatedLeader.pid && Number.isInteger(unrelatedLeader.pid) && unrelatedLeader.pid > 1) {
        try {
          process.kill(-unrelatedLeader.pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (escapedSetsid.pid && Number.isInteger(escapedSetsid.pid) && escapedSetsid.pid > 1) {
        try {
          process.kill(escapedSetsid.pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      if (existsSync(snapA)) removeReadOnlyTree(snapA);
      removeReadOnlyTree(tmp);
    }
  }, 25_000);
});
