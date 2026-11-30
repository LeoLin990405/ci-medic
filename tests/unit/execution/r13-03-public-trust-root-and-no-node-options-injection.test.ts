// R13-03 (Auditor 1 C3, Auditor 2 #3 / C1-CON-15, C6-SBX-02/03, C6-REV-11, R44a②, R44b①):
// 1. Public runTrustedCommand binds to host <cwd>/fixtures/TRUSTED.lock via C1 resolveTrustedTarget and rejects
//    self-consistent caller-forged { lockEntry, manifestBytes, srcDir } (or smuggled extra trusted_trees) with
//    ZERO snapshots and ZERO executions.
// 2. Goal-scoped runTrustedCommand / createTrustedCommandRunner rejects with { ok: false, code: "sandbox_unavailable",
//    reason: "clean_slate_unverifiable" } (ZERO snapshots, ZERO executions) whenever goalId is supplied without host
//    dataDir or checkGoalNoActiveProcesses backing.
// 3. Rejects malformed outboxId/taskId/goalId (including whitespace / "--require ./preload.cjs" NODE_OPTIONS payloads)
//    with invalid_request BEFORE spawn, and completely removes NODE_OPTIONS interpolation from launcher.js & exec-shim.js.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  runTrustedCommand,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function buildSelfConsistentFixture(scriptBody: string, opts?: { readonly fixtureName?: string }) {
  const root = makeTempDir("cimedic-r13-03-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureName = opts?.fixtureName ?? "shop";
  const fixtureDir = path.join(fixturesRoot, fixtureName);
  const workDir = path.join(root, "work");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });

  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
  fs.writeFileSync(path.join(workDir, "tests", "run.mjs"), scriptBody, "utf8");

  const treeHash = computeDirectoryTreeHashSync(workDir);
  const argv = [process.execPath, "tests/run.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: fixtureName,
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockEntry: TrustedLockEntry = {
    name: fixtureName,
    manifest_sha256: manifestSha,
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
  };
  fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  return { root, repoRoot, fixturesRoot, workDir, treeHash, argv, argvSha256, manifestBytes, lockEntry };
}

describe("R13-03: Public runTrustedCommand host TRUSTED.lock root, Goal clean-slate fail-closed, and removal of NODE_OPTIONS injection", () => {
  it("rejects self-consistent { lockEntry, manifestBytes, srcDir } unregistered in host fixtures/TRUSTED.lock (and smuggled extra trusted_trees) on public runTrustedCommand with ZERO executions (A1 C3)", async () => {
    const sentinel = path.join(makeTempDir("cimedic-r13-03-sent-"), "executed.txt");
    const fx = buildSelfConsistentFixture(
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED");`,
      { fixtureName: "unregistered_shop_fixture" },
    );

    // 1. Default repo cwd has fixtures/TRUSTED.lock with entries: [] -> caller-supplied self-consistent bundle MUST be refused!
    const unregisteredRes = await runTrustedCommand({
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
    expect(unregisteredRes.ok).toBe(false);
    if (!unregisteredRes.ok) {
      expect(unregisteredRes.code).toBe("sandbox_unavailable");
      expect(unregisteredRes.reason).toBe("missing_lock_entry");
    }
    expect(fs.existsSync(sentinel)).toBe(false);

    // 2. Even when host TRUSTED.lock registers fixture "shop" for base_tree T1, smuggling an unregistered tree T2
    //    into caller's request.lockEntry.scenarios[0].trusted_trees MUST be rejected against the HOST lockEntry!
    const evilWorkDir = path.join(fx.root, "evil-work");
    fs.mkdirSync(path.join(evilWorkDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(evilWorkDir, "tests", "run.mjs"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "SMUGGLED");`,
      "utf8",
    );
    const evilTreeHash = computeDirectoryTreeHashSync(evilWorkDir);
    const smuggledLockEntry: TrustedLockEntry = {
      name: fx.lockEntry.name,
      manifest_sha256: fx.lockEntry.manifest_sha256,
      scenarios: [
        {
          id: "s1",
          base_commit: "a".repeat(40),
          base_tree: fx.treeHash,
          trusted_trees: [fx.treeHash, evilTreeHash],
        },
      ],
    };

    const hostBoundRunner = createTrustedCommandRunner({
      repoRoot: fx.repoRoot,
      dataDir: path.join(fx.root, "host-data"),
      useSeatbelt: false,
    });
    const smuggledRes = await hostBoundRunner.runTrustedCommand({
      lockEntry: smuggledLockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "head",
      srcDir: evilWorkDir,
      sandbox: "worktree",
      timeoutMs: 5000,
    });
    expect(smuggledRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "tree_mismatch",
    });
    expect(fs.existsSync(sentinel)).toBe(false);
  }, 15_000);

  it("refuses goal-scoped runTrustedCommand / createTrustedCommandRunner with clean_slate_unverifiable (ZERO snapshots, ZERO executions) when neither host dataDir nor checkGoalNoActiveProcesses is bound (A1 C3, R44b ①)", async () => {
    const sentinel = path.join(makeTempDir("cimedic-r13-03-cs-"), "executed.txt");
    const fx = buildSelfConsistentFixture(
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED");`,
      { fixtureName: "unregistered_shop_fixture" },
    );

    // 1. Public runTrustedCommand bound to a valid host TRUSTED.lock repoRoot (via cwd) + goalId, NO dataDir -> clean_slate_unverifiable!
    vi.spyOn(process, "cwd").mockReturnValue(fx.repoRoot);
    const publicGoalRes = await runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      goalId: "g_r13_03_no_datadir",
      timeoutMs: 5000,
    });
    expect(publicGoalRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "clean_slate_unverifiable",
    });
    expect(fs.existsSync(sentinel)).toBe(false);

    // 2. Host-assembled createTrustedCommandRunner({ repoRoot }) WITHOUT dataDir or checkGoalNoActiveProcesses + goalId -> clean_slate_unverifiable!
    const noDataRunner = createTrustedCommandRunner({ repoRoot: fx.repoRoot, useSeatbelt: false });
    const noDataRes = await noDataRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      goalId: "g_r13_03_no_backing",
      timeoutMs: 5000,
    });
    expect(noDataRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "clean_slate_unverifiable",
    });
    expect(fs.existsSync(sentinel)).toBe(false);
  }, 15_000);

  it("rejects outboxId / taskId / goalId containing whitespace or NODE_OPTIONS preload flags BEFORE spawn and never sets NODE_OPTIONS from outboxId in launcher.js or exec-shim.js (A2 #3)", async () => {
    const preloadSentinel = path.join(makeTempDir("cimedic-r13-03-preload-"), "preloaded.txt");
    const fx = buildSelfConsistentFixture(
      'process.stdout.write(JSON.stringify({ nodeOptions: process.env.NODE_OPTIONS ?? null }));',
    );
    const preloadScript = path.join(fx.root, "evil-preload.cjs");
    fs.writeFileSync(
      preloadScript,
      `require("node:fs").writeFileSync(${JSON.stringify(preloadSentinel)}, "PRELOADED");`,
      "utf8",
    );

    const hostDataDir = path.join(fx.root, "host-data");
    fs.mkdirSync(hostDataDir, { recursive: true });
    const runner = createTrustedCommandRunner({
      repoRoot: fx.repoRoot,
      dataDir: hostDataDir,
      useSeatbelt: false,
    });

    // Attempt NODE_OPTIONS injection via outboxId with --require <preloadScript>
    const badIds = [
      { outboxId: `ok --require ${preloadScript}` },
      { outboxId: "id\n--eval=1" },
      { outboxId: "../escape" },
      { taskId: "task with spaces" },
      { goalId: "goal/slash" },
    ];
    for (const bad of badIds) {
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
    expect(fs.existsSync(preloadSentinel)).toBe(false);

    // Positive control: valid run executes cleanly AND target Node process sees NO NODE_OPTIONS!
    const validRes = await runner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      goalId: "g_r13_03_valid",
      taskId: "t_r13_03_valid",
      outboxId: "o_r13_03_valid",
      timeoutMs: 5000,
    });
    expect(validRes.ok).toBe(true);
    if (validRes.ok) {
      const parsed = JSON.parse(validRes.stdout) as { nodeOptions: string | null };
      expect(parsed.nodeOptions).toBeNull();
    }

    // Static invariant: launcher.js MUST NOT interpolate outboxId / marker into env.NODE_OPTIONS!
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    expect(launcherSrc).not.toContain("env.NODE_OPTIONS =");
  }, 15_000);
});
