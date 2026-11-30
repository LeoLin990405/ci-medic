// R19-05 (Auditor 1 #4 + Auditor 2 #6 / C6-INT-01, C6-TR-01, D-11, C6-SBX-02, C1-CON-15, R44b①):
// 1. The public execution bundle MUST accept an optional `fixtureSource` and, when
//    `<dataDir>/repos/<goalId>.git` does not exist yet on the first task run, verify the fixture base and
//    initialize the per-Goal integration repository BEFORE `sandbox.prepare(...)`.
// 2. `createConfinedReadOnlySnapshot` MUST materialize the executor copy DIRECTLY under
//    `<dataDir>/snapshots/` (rejecting symlinks, skipping `.git`), verify it there, and freeze it
//    0500/0400 — creating ZERO files in `TMPDIR` / `/tmp`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createExecutionExecutors,
  createProcessControl,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type StartWorkerPayload,
} from "../../../src/execution/index.js";
import { createTrustedCommandRunner } from "../../../src/execution/adapters/trusted-command-held.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pgidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R19-05",
  GIT_AUTHOR_EMAIL: "r19-05@local",
  GIT_COMMITTER_NAME: "R19-05",
  GIT_COMMITTER_EMAIL: "r19-05@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function countTmpSnapshotSlots(): number {
  // C1 snapshotWorkCopy resolves its scratch root from process.env.TMPDIR, so probe exactly that.
  const dir = process.env["TMPDIR"] ?? os.tmpdir();
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((n) => n.startsWith("cimedic-snap-")).length;
}

afterEach(() => {
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

interface Fixture {
  readonly root: string;
  readonly repoRoot: string;
  readonly fixturesRoot: string;
  readonly trustedLockPath: string;
  readonly dataDir: string;
  readonly goal: GoalSnapshot;
  readonly baseCommit: string;
  readonly headCommit: string;
  readonly srcRepo: string;
  readonly baseTree: string;
  readonly argv: readonly string[];
  readonly argvSha256: string;
  readonly manifestSha256: string;
}

function buildFixture(goalId: string): Fixture {
  const root = makeTempDir("cimedic-r19-05-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const dataDir = path.join(root, "data");
  const srcRepo = path.join(root, "src-repo");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "cart.test.mjs"), 'console.log("TAP version 13\\nok 1 - a\\n1..1");\n', "utf8");
  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 2;\n", "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  const argv = [process.execPath, "tests/cart.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    test_globs: ["tests/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
  const lockEntry = {
    name: "shop",
    manifest_sha256: manifestSha256,
    scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [headTree] }],
  };
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(trustedLockPath, JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha256,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4_194_300 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
  return {
    root, repoRoot, fixturesRoot, trustedLockPath, dataDir, goal,
    baseCommit, headCommit, srcRepo, baseTree, argv, argvSha256, manifestSha256,
  };
}

describe("R19-05: public FixtureSource auto-init wiring and direct <dataDir>/snapshots materialization", () => {
  it("initializes <dataDir>/repos/<goalId>.git from the injected FixtureSource BEFORE sandbox.prepare on an empty dataDir (A1 #4)", async () => {
    const goalId = "g_r19_05_init";
    const fx = buildFixture(goalId);
    const integrationRepoDir = path.join(fx.dataDir, "repos", `${goalId}.git`);
    // Empty dataDir: NO <dataDir>/repos/<goalId>.git yet.
    expect(fs.existsSync(integrationRepoDir)).toBe(false);

    const materialized: string[] = [];
    const fixtureSource = {
      async materializeBase(_fixture: string, _scenario: string) {
        materialized.push(`${_fixture}:${_scenario}`);
        const stage = makeTempDir("cimedic-r19-05-base-");
        runGit(stage, ["clone", "--quiet", fx.srcRepo, "work"]);
        const workDir = path.join(stage, "work");
        runGit(workDir, ["checkout", "--quiet", fx.baseCommit]);
        return {
          path: workDir,
          baseCommit: fx.baseCommit,
          baseTree: fx.baseTree,
          async dispose() {},
        };
      },
    };

    let prepareSawIntegrationRepo: boolean | null = null;
    let prepareSpec: { baseCommit: string; integrationRepoDir?: string } | null = null;
    const workspaceRoot = makeTempDir("cimedic-r19-05-ws-");
    const bundle = createExecutionExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      fixtureSource,
      sandbox: {
        async prepare(spec: { goalId: string; taskId: string; outboxId: string; baseCommit: string; integrationRepoDir?: string }) {
          prepareSawIntegrationRepo =
            typeof spec.integrationRepoDir === "string" ? fs.existsSync(spec.integrationRepoDir) : false;
          prepareSpec = { baseCommit: spec.baseCommit, ...(spec.integrationRepoDir !== undefined ? { integrationRepoDir: spec.integrationRepoDir } : {}) };
          const treeDir = path.join(workspaceRoot, spec.taskId, "tree");
          const metaDir = path.join(workspaceRoot, spec.taskId, ".cimedic", spec.outboxId);
          fs.cpSync(fx.srcRepo, treeDir, {
            recursive: true,
            filter: (source: string) => path.basename(source) !== ".git",
          });
          return {
            workspace: { rootDir: path.dirname(treeDir), treeDir, metaDir, writeConfinement: "none" as const },
            async dispose() {},
          };
        },
      },
      runner: {
        async start() {
          return {
            handle: {
              pgid: 4242,
              launcherPid: 4200,
              leaderStart: "2026-11-29T00:00:01.000Z",
              async release() {},
              async stop() {},
              async shortenGrace() {},
              wait() {
                return new Promise((resolve) => {
                  setTimeout(() => resolve({ exitCode: 0, signal: null, groupEmptyConfirmed: true }), 5);
                });
              },
            },
            async dispose() {},
          };
        },
      },
      processControl: createProcessControl(),
    });

    const cmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: "o_r19_05_init",
      goal_id: goalId,
      task_id: "t_r19_05_init",
      kind: "start_worker",
      payload: {
        task_id: "t_r19_05_init",
        base_commit: fx.baseCommit,
        scope_globs: ["src/**"],
        instructions: "r19-05 auto init",
        mode: "noop",
      },
      attempts: 1,
      claim_token: "tok_r19_05_init",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY01",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r19-05",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await bundle.start_worker.execute(cmd, ctx);
    expect(res.kind).not.toBe("dead");
    expect(materialized).toEqual(["shop:s1"]);
    // The integration repository MUST already exist when the sandbox prepares the workspace.
    expect(prepareSawIntegrationRepo).toBe(true);
    expect(prepareSpec?.integrationRepoDir).toBe(integrationRepoDir);
    expect(prepareSpec?.baseCommit).toBe(fx.baseCommit);
    expect(fs.existsSync(path.join(integrationRepoDir, "HEAD"))).toBe(true);
    const objType = runGit(integrationRepoDir, ["cat-file", "-t", fx.baseCommit]);
    expect(objType).toBe("commit");
  }, 60_000);

  it("materializes the trusted snapshot copy directly under <dataDir>/snapshots with ZERO TMPDIR/tmp slots and 0500/0400 files (A2 #6)", async () => {
    const goalId = "g_r19_05_snap";
    const fx = buildFixture(goalId);

    // Work copy of the verified base tree (what runTrustedCommand receives as srcDir).
    const workcopy = makeTempDir("cimedic-r19-05-wc-");
    runGit(workcopy, ["clone", "--quiet", fx.srcRepo, "base"]);
    const srcDir = path.join(workcopy, "base");
    runGit(srcDir, ["checkout", "--quiet", fx.baseCommit]);
    fs.rmSync(path.join(srcDir, ".git"), { recursive: true, force: true });

    // Hermetic TMPDIR probe with an event-driven watcher: any `cimedic-snap-*` slot created here is the
    // forbidden /tmp intermediate for the first full snapshot (C1-CON-15 / R44b①).
    const tmpProbe = makeTempDir("cimedic-r19-05-tmpdir-");
    const prevTmpdir = process.env["TMPDIR"];
    process.env["TMPDIR"] = tmpProbe;
    const before = countTmpSnapshotSlots();
    const tmpSlotsCreated = new Set<string>();
    const tmpWatcher = fs.watch(tmpProbe, (_event, name) => {
      if (typeof name === "string" && name.startsWith("cimedic-snap-")) tmpSlotsCreated.add(name);
    });
    tmpWatcher.on("error", () => {
      // Ignore watcher back-pressure during hermetic TMPDIR probe (R21-05 EMFILE hygiene).
    });
    const snapshotsSeen: Array<{
      dir: string;
      dirMode: number;
      fileMode: number;
      hasGit: boolean;
      tmpSlots: number;
    }> = [];
    try {
    const runner = createTrustedCommandRunner({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      checkGoalNoActiveProcesses: async () => true,
      onSnapshotReady: (snapshotDir: string) => {
        snapshotsSeen.push({
          dir: snapshotDir,
          dirMode: fs.statSync(snapshotDir).mode & 0o777,
          fileMode: fs.statSync(path.join(snapshotDir, "src", "cart.mjs")).mode & 0o777,
          hasGit: fs.existsSync(path.join(snapshotDir, ".git")),
          tmpSlots: countTmpSnapshotSlots(),
        });
      },
    });
    const res = await runner.runTrustedCommand({
      lockEntry: {
        name: "shop",
        manifest_sha256: fx.manifestSha256,
        scenarios: [{ id: "s1", base_commit: fx.baseCommit, base_tree: fx.baseTree, trusted_trees: [fx.baseTree] }],
      },
      manifestBytes: fs.readFileSync(path.join(fx.fixturesRoot, "shop", "cimedic.json")),
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir,
      sandbox: "worktree",
      goalId,
      taskId: "t_r19_05_snap",
      outboxId: "o_r19_05_snap",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // The executed snapshot is materialized STRICTLY under <dataDir>/snapshots/<slot>/copy.
    expect(snapshotsSeen.length).toBe(1);
    const seen = snapshotsSeen[0]!;
    const expectedPrefix = path.join(fx.dataDir, "snapshots") + path.sep;
    expect(seen.dir.startsWith(expectedPrefix)).toBe(true);
    expect(path.basename(path.dirname(seen.dir))).toMatch(/^cimedic-snap-/);
    expect(path.basename(seen.dir)).toBe("copy");
    // `.git` is skipped and the tree is frozen read-only (dir 0500 / file 0400).
    expect(seen.hasGit).toBe(false);
    expect(seen.dirMode).toBe(0o500);
    expect(seen.fileMode).toBe(0o400);

    // ZERO cimedic-snap-* slots created in TMPDIR or /tmp, during the run AND afterwards.
    expect(Array.from(tmpSlotsCreated)).toEqual([]);
    expect(countTmpSnapshotSlots()).toBe(before);
    expect(countTmpSnapshotSlots()).toBe(0);
    } finally {
      tmpWatcher.close();
      if (prevTmpdir === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = prevTmpdir;
    }
  }, 60_000);
});
