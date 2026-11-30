// R14-01 (Auditor 1 C1, Imp #1; Auditor 2 #1 / C1-CON-15, C6-SBX-02, C6-REV-11, R44a②):
// 1. Every public execution & review factory (createTrustedCommandRunner, runTrustedCommand,
//    createTrustedReviewCommandRunner, createReviewExecutors) MUST require authoritative host
//    repoRoot / TRUSTED.lock binding and reject missing trust root OR unregistered self-consistent
//    { lockEntry, manifestBytes, srcDir } with ZERO snapshots and ZERO spawns.
// 2. Process/metadata IDs (taskId, outboxId, goalId, goalTaskIds, goalOutboxIds) MUST reject
//    standalone '.' and '..' (and any '..' traversal segment) with invalid_request BEFORE any
//    path join, probe, snapshot, or spawn.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  runTrustedCommand,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { createTrustedReviewCommandRunner } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup race
    }
  }
});

function buildSelfConsistentFixture(sentinelPath: string) {
  const root = makeTempDir("cimedic-r14-01-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const dataDir = path.join(root, "data");
  const workDir = path.join(root, "work");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
  fs.writeFileSync(
    path.join(workDir, "tests", "run.mjs"),
    `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinelPath)}, "EXECUTED"); console.log("OK");\n`,
    "utf8",
  );

  const treeHash = computeDirectoryTreeHashSync(workDir);
  const argv = [process.execPath, "tests/run.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestBytes = Buffer.from(
    JSON.stringify({
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    }),
    "utf8",
  );
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockEntry: TrustedLockEntry = {
    name: "shop",
    manifest_sha256: manifestSha256,
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
  };
  fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  // Also create an empty host repo whose TRUSTED.lock has entries: [] (unregistered host lock)
  const emptyRepoRoot = path.join(root, "empty-repo");
  fs.mkdirSync(path.join(emptyRepoRoot, "fixtures"), { recursive: true });
  fs.writeFileSync(path.join(emptyRepoRoot, "fixtures", "TRUSTED.lock"), JSON.stringify({ entries: [] }), "utf8");

  return { root, repoRoot, emptyRepoRoot, dataDir, workDir, treeHash, argv, argvSha256, manifestBytes, lockEntry };
}

describe("R14-01: Host TRUSTED.lock binding across all public execution/review factories & '.' / '..' ID rejection", () => {
  it("rejects missing host repoRoot/TRUSTED.lock AND unregistered self-consistent inputs across BOTH createTrustedCommandRunner and createTrustedReviewCommandRunner with ZERO snapshots and ZERO spawns (A1 C1, A2 #1)", async () => {
    const sentinel = path.join(makeTempDir("cimedic-r14-01-sent-"), "ran.txt");
    const fx = buildSelfConsistentFixture(sentinel);
    const snapDirPath = path.join(fx.dataDir, "snapshots");

    // 1. Public createTrustedCommandRunner WITHOUT repoRoot/fixturesRoot -> MUST fail closed with 0 snapshots & 0 spawns!
    const unboundExecRunner = createTrustedCommandRunner({
      dataDir: fx.dataDir,
      useSeatbelt: false,
    });
    const unboundExecRes = await unboundExecRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      timeoutMs: 5000,
    });
    expect(unboundExecRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "missing_lock_entry",
    });
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(fs.existsSync(snapDirPath) ? fs.readdirSync(snapDirPath) : []).toHaveLength(0);

    // 2. Public createTrustedCommandRunner bound to emptyRepoRoot (entries: []) -> MUST reject unregistered self-consistent input!
    const emptyHostExecRunner = createTrustedCommandRunner({
      repoRoot: fx.emptyRepoRoot,
      dataDir: fx.dataDir,
      useSeatbelt: false,
    });
    const emptyHostExecRes = await emptyHostExecRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      timeoutMs: 5000,
    });
    expect(emptyHostExecRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "missing_lock_entry",
    });
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(fs.existsSync(snapDirPath) ? fs.readdirSync(snapDirPath) : []).toHaveLength(0);

    // 3. Public createTrustedReviewCommandRunner WITHOUT repoRoot/fixturesRoot -> MUST reject with 0 snapshots & 0 spawns!
    const unboundReviewRunner = createTrustedReviewCommandRunner({
      dataDir: fx.dataDir,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const unboundReviewRes = await unboundReviewRunner.runTrustedStage({
      binding: {
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        commandId: "test",
        argvSha256: fx.argvSha256,
        testGlobs: ["tests/**"],
      },
      role: "base",
      srcDir: fx.workDir,
      goalId: "g_r14_01_unbound_rev",
      taskId: "t_r14_01_unbound_rev",
      outboxId: "o_r14_01_unbound_rev",
      metaDir: path.join(fx.dataDir, "reviews", "t_r14_01_unbound_rev", ".cimedic", "o_r14_01_unbound_rev"),
      timeoutMs: 5000,
    });
    expect(unboundReviewRes).toEqual({
      kind: "admission_failed",
      reason: "missing_lock_entry",
    });
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(fs.existsSync(snapDirPath) ? fs.readdirSync(snapDirPath) : []).toHaveLength(0);

    // 4. Positive control: createTrustedReviewCommandRunner bound to fx.repoRoot executes cleanly!
    const boundReviewRunner = createTrustedReviewCommandRunner({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    } as Parameters<typeof createTrustedReviewCommandRunner>[0]);
    const boundReviewRes = await boundReviewRunner.runTrustedStage({
      binding: {
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        commandId: "test",
        argvSha256: fx.argvSha256,
        testGlobs: ["tests/**"],
      },
      role: "base",
      srcDir: fx.workDir,
      goalId: "g_r14_01_bound_rev",
      taskId: "t_r14_01_bound_rev",
      outboxId: "o_r14_01_bound_rev",
      metaDir: path.join(fx.dataDir, "reviews", "t_r14_01_bound_rev", ".cimedic", "o_r14_01_bound_rev"),
      timeoutMs: 5000,
    });
    expect(boundReviewRes.kind).toBe("ok");
    expect(fs.existsSync(sentinel)).toBe(true);
  }, 20_000);

  it("rejects standalone '.' and '..' (and '..' segments) in taskId, outboxId, goalId, goalTaskIds, and goalOutboxIds with invalid_request BEFORE any path join, probe, snapshot, or spawn (A1 Imp #1)", async () => {
    const sentinel = path.join(makeTempDir("cimedic-r14-01-dot-"), "ran.txt");
    const fx = buildSelfConsistentFixture(sentinel);
    let probeCalled = false;
    let checkCalled = false;

    const runner = createTrustedCommandRunner({
      repoRoot: fx.repoRoot,
      dataDir: fx.dataDir,
      useSeatbelt: true,
      probeSeatbeltFn: () => {
        probeCalled = true;
        return "none";
      },
      checkGoalNoActiveProcesses: async () => {
        checkCalled = true;
        return true;
      },
    });

    const badPayloads = [
      { taskId: "." },
      { taskId: ".." },
      { taskId: "a..b" },
      { outboxId: "." },
      { outboxId: ".." },
      { outboxId: "x..y" },
      { goalId: "." },
      { goalId: ".." },
      { goalTaskIds: ["t_ok", ".."] },
      { goalOutboxIds: ["."] },
    ];

    for (const bad of badPayloads) {
      const res = await runner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workDir,
        sandbox: "worktree",
        ...bad,
        timeoutMs: 5000,
      });
      expect(res).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });
    }

    // Also verify top-level public runTrustedCommand rejects '.' and '..' BEFORE lock lookup!
    const topDot = await runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      taskId: "..",
      outboxId: ".",
      timeoutMs: 5000,
    });
    expect(topDot).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "invalid_request",
    });

    expect(probeCalled).toBe(false);
    expect(checkCalled).toBe(false);
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(fs.existsSync(path.join(fx.dataDir, "snapshots"))).toBe(false);
    expect(fs.existsSync(path.join(fx.dataDir, "reviews"))).toBe(false);
  }, 15_000);
});
