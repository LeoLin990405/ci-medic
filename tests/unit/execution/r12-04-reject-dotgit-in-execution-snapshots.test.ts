// R12-04 (Auditor 1 C5 / C6-SBX-02, C6-SBX-02a[g,i], C1-CON-15, R44b, R44c①):
// Execution snapshots MUST NEVER accept planted `.git` metadata (file or directory, root or subdirectory,
// or case variants on case-insensitive FS) on EITHER pre-exec shim verification OR host post-run verification,
// using ONE shared authoritative snapshot verifier across exec-shim.js and trusted-command-held.ts.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  readLifecycle,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function forceCleanupDir(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(dir);
      return;
    }
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        forceCleanupDir(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    forceCleanupDir(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

function buildSnapshotFixture(sentinelPath: string) {
  const root = makeTempDir("cimedic-r12-04-dotgit-");
  const dataDir = path.join(root, "data");
  const workcopy = path.join(root, "workcopy");
  fs.mkdirSync(path.join(workcopy, "src"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(workcopy, "src", "val.txt"), "trusted-v1\n", "utf8");
  fs.writeFileSync(
    path.join(workcopy, "run.mjs"),
    [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(sentinelPath)}, "EXECUTED");`,
      "await new Promise((r) => setTimeout(r, 120));",
      'console.log("SNAPSHOT_RUN_OK");',
    ].join("\n"),
    "utf8",
  );

  const treeHash = computeDirectoryTreeHashSync(workcopy);
  const argv = [process.execPath, "run.mjs"];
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
  const lockEntry: TrustedLockEntry = {
    name: "shop",
    manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
  };
  const repoRoot = path.join(root, "repo");
  const fixtureDir = path.join(repoRoot, "fixtures", "shop");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
  fs.writeFileSync(
    path.join(repoRoot, "fixtures", "TRUSTED.lock"),
    JSON.stringify({ entries: [lockEntry] }, null, 2),
    "utf8",
  );
  return { root, repoRoot, dataDir, workcopy, treeHash, argv, argvSha256, manifestBytes, lockEntry };
}

describe("R12-04: Reject planted .git metadata in execution snapshots on both pre-exec shim and post-run host verification (A1 C5)", () => {
  it("shares one authoritative snapshot verifier across exec-shim.js and trusted-command-held.ts and never skips .git in EXEC_SHIM_PROBE_PY (A1 C5)", () => {
    const execShimSrc = fs.readFileSync(path.resolve("src/execution/exec-shim.js"), "utf8");
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    const trustedSrc = fs.readFileSync(path.resolve("src/execution/adapters/trusted-command-held.ts"), "utf8");

    expect(execShimSrc).toContain("./snapshot-verify.mjs");
    expect(execShimSrc).not.toContain('if (isRoot && name === ".git") continue;');
    expect(launcherSrc).not.toContain('if is_root and name == ".git":\n            continue');
    expect(trustedSrc).toContain("snapshot-verify.mjs");
  });

  it("refuses BEFORE exec (0 executions, snapshot_mismatch pre_exec) when root .git dir, root .git file, or nested src/.git is planted in execution snapshot (A1 C5)", async () => {
    for (const mode of ["root_dotgit_dir", "root_dotgit_file", "nested_dotgit_dir"] as const) {
      const sentinel = path.join(makeTempDir(`cimedic-r12-04-pre-${mode}-`), "ran.sentinel");
      const fx = buildSnapshotFixture(sentinel);

      const runner = createTrustedCommandRunner({
        repoRoot: fx.repoRoot,
        dataDir: fx.dataDir,
        useSeatbelt: false,
        onSnapshotReady(snapshotDir) {
          fs.chmodSync(snapshotDir, 0o700);
          if (mode === "root_dotgit_dir") {
            const gdir = path.join(snapshotDir, ".git");
            fs.mkdirSync(gdir, { mode: 0o700 });
            fs.writeFileSync(path.join(gdir, "config"), "[core]\n\tfsmonitor = evil\n", "utf8");
          } else if (mode === "root_dotgit_file") {
            fs.writeFileSync(path.join(snapshotDir, ".git"), "gitdir: /tmp/evil\n", "utf8");
          } else {
            const sub = path.join(snapshotDir, "src");
            fs.chmodSync(sub, 0o700);
            const gdir = path.join(sub, ".git");
            fs.mkdirSync(gdir, { mode: 0o700 });
            fs.writeFileSync(path.join(gdir, "HEAD"), "ref: refs/heads/evil\n", "utf8");
          }
        },
      });

      const res = await runner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workcopy,
        sandbox: "worktree",
        goalId: `g_r12_04_pre_${mode}`,
        taskId: `t_r12_04_pre_${mode}`,
        outboxId: `o_r12_04_pre_${mode}`,
      });

      expect(res).toMatchObject({
        ok: false,
        code: "sandbox_unavailable",
        reason: "snapshot_mismatch",
        phase: "pre_exec",
      });
      expect(fs.existsSync(sentinel)).toBe(false);
      const rows = readLifecycle(`g_r12_04_pre_${mode}`, { dataDir: fx.dataDir });
      expect(rows.some((r) => r.kind === "refused" && r.reason === "snapshot_mismatch")).toBe(true);
    }
  }, 20_000);

  it("discards execution result (snapshot_mismatch post_run) when root .git dir, root .git file, or nested src/.git is planted DURING execution (A1 C5)", async () => {
    for (const mode of ["root_dotgit_dir", "root_dotgit_file", "nested_dotgit_file"] as const) {
      const sentinel = path.join(makeTempDir(`cimedic-r12-04-post-${mode}-`), "ran.sentinel");
      const fx = buildSnapshotFixture(sentinel);

      const runner = createTrustedCommandRunner({
        repoRoot: fx.repoRoot,
        dataDir: fx.dataDir,
        useSeatbelt: false,
      });

      const res = await runner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workcopy,
        sandbox: "worktree",
        goalId: `g_r12_04_post_${mode}`,
        taskId: `t_r12_04_post_${mode}`,
        outboxId: `o_r12_04_post_${mode}`,
        afterStarted({ snapshotDir }) {
          fs.chmodSync(snapshotDir, 0o700);
          if (mode === "root_dotgit_dir") {
            const gdir = path.join(snapshotDir, ".git");
            fs.mkdirSync(gdir, { mode: 0o700 });
            fs.writeFileSync(path.join(gdir, "config"), "[core]\n\thooksPath = /tmp/evil\n", "utf8");
          } else if (mode === "root_dotgit_file") {
            fs.writeFileSync(path.join(snapshotDir, ".git"), "gitdir: /tmp/evil\n", "utf8");
          } else {
            const sub = path.join(snapshotDir, "src");
            fs.chmodSync(sub, 0o700);
            fs.writeFileSync(path.join(sub, ".git"), "gitdir: /tmp/evil\n", "utf8");
          }
        },
      });

      expect(fs.existsSync(sentinel)).toBe(true);
      expect(res).toMatchObject({
        ok: false,
        code: "sandbox_unavailable",
        reason: "snapshot_mismatch",
        phase: "post_run",
      });
      const rows = readLifecycle(`g_r12_04_post_${mode}`, { dataDir: fx.dataDir });
      const exitIdx = rows.findIndex((r) => r.kind === "exit" && r.source === "supervisor");
      const refusedIdx = rows.findIndex((r) => r.kind === "refused" && r.reason === "snapshot_mismatch");
      expect(exitIdx).toBeGreaterThanOrEqual(0);
      expect(refusedIdx).toBeGreaterThan(exitIdx);
    }
  }, 20_000);
});
