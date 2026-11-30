// R20-02 (Auditor 1 #2 + Auditor 2 #2 / C6-SBX-02, C1-CON-15, R44b①, D-6):
// The direct-to-disk snapshot copier MUST anchor BOTH source and destination parent dirfds and
// read/write through opened O_NOFOLLOW handles (never re-resolve a checked path), and MUST register
// the allocated snapshot directory for cleanup BEFORE writing entries so a copy/freeze throw leaves
// ZERO residue. A source-entry symlink swap must never read out-of-bounds bytes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrustedCommandRunner } from "../../../src/execution/adapters/trusted-command-held.js";
import { computeDirectoryTreeHashSync } from "../../../src/execution/adapters/vcs/git-vcs.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R20-02",
  GIT_AUTHOR_EMAIL: "r20-02@local",
  GIT_COMMITTER_NAME: "R20-02",
  GIT_COMMITTER_EMAIL: "r20-02@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout ?? "").trim();
}

interface Fixture {
  readonly root: string;
  readonly repoRoot: string;
  readonly fixturesRoot: string;
  readonly trustedLockPath: string;
  readonly dataDir: string;
  readonly srcRepo: string;
  readonly baseCommit: string;
  readonly baseTree: string;
  readonly argvSha256: string;
  readonly manifestSha256: string;
  readonly manifestBytes: Buffer;
  readonly lockEntry: {
    name: string;
    manifest_sha256: string;
    scenarios: Array<{ id: string; base_commit: string; base_tree: string; trusted_trees: string[] }>;
  };
}

function buildFixture(goalId: string): Fixture {
  const root = makeTempDir(`cimedic-r20-02-${goalId}-`);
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
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "cart.test.mjs"), 'console.log("TAP version 13\\nok 1 - a\\n1..1");\n', "utf8");
  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);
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
    scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [baseTree] }],
  };
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(trustedLockPath, JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");
  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, srcRepo, baseCommit, baseTree, argvSha256, manifestSha256, manifestBytes, lockEntry };
}

function makeWorkcopy(fx: Fixture): string {
  const workcopy = makeTempDir("cimedic-r20-02-wc-");
  runGit(workcopy, ["clone", "--quiet", fx.srcRepo, "base"]);
  const srcDir = path.join(workcopy, "base");
  runGit(srcDir, ["checkout", "--quiet", fx.baseCommit]);
  return srcDir;
}

function snapshotSlots(dataDir: string): string[] {
  const snapshotsRoot = path.join(dataDir, "snapshots");
  if (!fs.existsSync(snapshotsRoot)) return [];
  return fs.readdirSync(snapshotsRoot).filter((n) => n.startsWith("cimedic-snap-"));
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R20-02: dirfd-anchored snapshot copier with pre-registered error cleanup", () => {
  it("a mid-copy write fault leaves ZERO leaked partial snapshot directory (A1 #2, A2 #2)", async () => {
    const fx = buildFixture("g_leak");
    const srcDir = makeWorkcopy(fx);
    const runner = createTrustedCommandRunner({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      checkGoalNoActiveProcesses: async () => true,
    });

    // Fault the second pinned write so the first file already landed (partial snapshot) before the throw.
    const realWriteSync = fs.writeSync.bind(fs);
    let writeCalls = 0;
    vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
      writeCalls += 1;
      if (writeCalls === 2) {
        throw Object.assign(new Error("EIO: injected mid-copy fault"), { code: "EIO" });
      }
      return (realWriteSync as unknown as (...a: unknown[]) => number)(fd, ...rest);
    }) as unknown as typeof fs.writeSync);

    try {
      await runner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir,
        sandbox: "worktree",
        goalId: "g_leak",
        taskId: "t_r20_02_leak",
        outboxId: "o_r20_02_leak",
      });
    } catch {
      // A throw is acceptable; the invariant below is zero residue regardless.
    }
    vi.restoreAllMocks();

    expect(snapshotSlots(fx.dataDir)).toEqual([]);
  }, 60_000);

  it("a source-entry symlink swap during copy never reads out-of-bounds bytes and leaves zero residue (A2 #2)", async () => {
    const fx = buildFixture("g_swap");
    const srcDir = makeWorkcopy(fx);
    const runner = createTrustedCommandRunner({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      checkGoalNoActiveProcesses: async () => true,
    });

    const externalSecret = path.join(fx.root, "external-secret.txt");
    const MARKER = "R20_02_OUT_OF_BOUNDS_SECRET";
    fs.writeFileSync(externalSecret, `${MARKER}\n`, "utf8");

    // Intercept the legacy path-reopening read: swap the checked source entry to a symlink pointing
    // OUTSIDE the trusted tree right before the read, and record whether out-of-bounds bytes were read.
    const realReadFileSync = fs.readFileSync.bind(fs);
    let swapped = false;
    let outOfBoundsRead = false;
    vi.spyOn(fs, "readFileSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      if (typeof p === "string" && p.startsWith(srcDir + path.sep) && !swapped && p.endsWith("cart.mjs")) {
        swapped = true;
        try {
          fs.unlinkSync(p);
          fs.symlinkSync(externalSecret, p);
        } catch {
          // ignore swap race
        }
      }
      const buf = (realReadFileSync as unknown as (...a: unknown[]) => Buffer)(p, ...rest);
      if (Buffer.isBuffer(buf) && buf.includes(MARKER)) outOfBoundsRead = true;
      return buf;
    }) as unknown as typeof fs.readFileSync);

    try {
      await runner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir,
        sandbox: "worktree",
        goalId: "g_swap",
        taskId: "t_r20_02_swap",
        outboxId: "o_r20_02_swap",
      });
    } catch {
      // fail-closed rejection is acceptable
    }
    vi.restoreAllMocks();

    expect(outOfBoundsRead).toBe(false);
    expect(snapshotSlots(fx.dataDir)).toEqual([]);
  }, 60_000);
});
