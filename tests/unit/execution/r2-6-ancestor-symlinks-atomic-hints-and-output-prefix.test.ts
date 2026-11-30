// R2-6 (Auditor1 #6 / Auditor2 C6, C10):
// - Ancestor symlink verification from trusted dataDir across WorktreeSandbox, FsExecutionRuntime, FsReviewCopyPreparer, and launcher.js
// - Exclusive O_CREAT | O_EXCL | O_NOFOLLOW creation / atomic temp-file replacement for hint files & git export (no symlink follow, no hardlink truncation)
// - Exact line-boundary prefix preservation at L0 output cap in launcher.js (chunk-size independent)
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createWorktreeSandbox } from "../../../src/execution/adapters/sandbox/worktree-sandbox.js";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import { createFsReviewCopyPreparer } from "../../../src/review/adapters/runtime/fs-review-copy.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@local",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R2-6: Full ancestor symlink defense, safe atomic hint/export writes, and chunk-independent L0 output prefix", () => {
  it("WorktreeSandbox.prepare rejects symlinked ancestor .cimedic and never writes or deletes outside dataDir", async () => {
    const dataDir = makeTmpDir("cimedic-r2-6-ws-data-");
    const outsideDir = makeTmpDir("cimedic-r2-6-ws-out-");
    const precious = path.join(outsideDir, "precious.txt");
    fs.writeFileSync(precious, "DO_NOT_TOUCH\n");

    const taskRoot = path.join(dataDir, "workspaces", "t_anc");
    fs.mkdirSync(taskRoot, { recursive: true });
    // Intermediate ancestor `.cimedic` is a symlink pointing outside dataDir!
    fs.symlinkSync(outsideDir, path.join(taskRoot, ".cimedic"));

    const sbx = createWorktreeSandbox({ dataDir, probeSeatbelt: false });
    await expect(
      sbx.prepare({
        goalId: "g_anc",
        taskId: "t_anc",
        outboxId: "o_anc",
        baseCommit: "a".repeat(40),
      }),
    ).rejects.toThrow(/symlink/i);

    expect(fs.readFileSync(precious, "utf8")).toBe("DO_NOT_TOUCH\n");
    expect(fs.existsSync(path.join(outsideDir, "o_anc"))).toBe(false);
  });

  it("FsReviewCopyPreparer rejects symlinked reviews/<taskId> ancestor BEFORE rmSync so external files are never deleted", async () => {
    const dataDir = makeTmpDir("cimedic-r2-6-rev-data-");
    const outsideDir = makeTmpDir("cimedic-r2-6-rev-out-");
    const outsideTarget = path.join(outsideDir, "o_rev_link");
    fs.mkdirSync(outsideTarget, { recursive: true });
    const precious = path.join(outsideTarget, "precious.txt");
    fs.writeFileSync(precious, "DO_NOT_DELETE\n");

    fs.mkdirSync(path.join(dataDir, "reviews"), { recursive: true });
    fs.symlinkSync(outsideDir, path.join(dataDir, "reviews", "t_rev_link"));

    const preparer = createFsReviewCopyPreparer({ dataDir });
    await expect(
      preparer.prepareCopies({
        goalId: "g_rev",
        taskId: "t_rev_link",
        outboxId: "o_rev_link",
        baseCommit: "a".repeat(40),
        headCommit: "b".repeat(40),
      }),
    ).rejects.toThrow(/symlink/i);

    // External file MUST STILL EXIST untouched!
    expect(fs.readFileSync(precious, "utf8")).toBe("DO_NOT_DELETE\n");
  });

  it("FsExecutionRuntime writeReleaseAuth refuses leaf symlink AND launcher.js refuses leaf symlink / hardlink truncation on launcher.json", async () => {
    const dataDir = makeTmpDir("cimedic-r2-6-hint-data-");
    const outsideDir = makeTmpDir("cimedic-r2-6-hint-out-");
    const outsideAuth = path.join(outsideDir, "host-auth.txt");
    const outsideLauncher = path.join(outsideDir, "host-launcher.txt");
    fs.writeFileSync(outsideAuth, "HOST_AUTH_ORIG\n");
    fs.writeFileSync(outsideLauncher, "HOST_LAUNCHER_ORIG\n");

    const metaDir = path.join(dataDir, "workspaces", "t_hint", ".cimedic", "o_hint");
    const treeDir = path.join(dataDir, "workspaces", "t_hint", "tree");
    const tempDir = path.join(dataDir, "workspaces", "t_hint", "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Plant leaf symlink for release_authorized
    fs.symlinkSync(outsideAuth, path.join(metaDir, "release_authorized"));
    const runtime = createFsExecutionRuntime(dataDir);
    expect(() => runtime.writeReleaseAuth(metaDir, "worker", "2026-11-28T00:00:00.000Z")).toThrow(/symlink/i);
    expect(fs.readFileSync(outsideAuth, "utf8")).toBe("HOST_AUTH_ORIG\n");

    // Plant leaf symlink for launcher.json -> launcher.js MUST NOT overwrite external host file!
    fs.symlinkSync(outsideLauncher, path.join(metaDir, "launcher.json"));
    await expect(
      startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_hint",
        taskId: "t_hint",
        outboxId: "o_hint",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      }),
    ).rejects.toThrow();
    expect(fs.readFileSync(outsideLauncher, "utf8")).toBe("HOST_LAUNCHER_ORIG\n");
  });

  it("GitVcs.exportTree creates files exclusively (O_EXCL) so a pre-existing hardlink in destDir is NEVER truncated", async () => {
    const src = makeTmpDir("cimedic-r2-6-git-src-");
    git(src, ["init", "--quiet"]);
    fs.writeFileSync(path.join(src, "hello.txt"), "EXPORTED_OVERWRITE\n");
    git(src, ["add", "-A"]);
    git(src, ["commit", "-m", "init"]);
    const commit = git(src, ["rev-parse", "HEAD"]);

    const outsideDir = makeTmpDir("cimedic-r2-6-hl-out-");
    const outsideFile = path.join(outsideDir, "host-hardlink.txt");
    fs.writeFileSync(outsideFile, "HOST_ORIGINAL_HARDLINK\n");

    const destDir = path.join(makeTmpDir("cimedic-r2-6-hl-dest-"), "tree");
    fs.mkdirSync(destDir, { recursive: true });
    // Plant a hardlink pointing to the external host file inode!
    fs.linkSync(outsideFile, path.join(destDir, "hello.txt"));

    const vcs = createGitVcs();
    await expect(vcs.exportTree(src, commit, destDir)).rejects.toThrow(/EEXIST|exists|exclusive/i);
    // External inode MUST remain untouched!
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("HOST_ORIGINAL_HARDLINK\n");
  });

  it("launcher.js preserves exact valid 10-line prefix regardless of whether 15 lines arrive in 1 single chunk or 15 separate chunks", async () => {
    async function runWithScript(script: string): Promise<{ lines: string[]; l0Resource?: string }> {
      const base = makeTmpDir("cimedic-r2-6-chunk-");
      const dataDir = path.join(base, "data");
      const rootDir = path.join(dataDir, "workspaces", "t_chk");
      const treeDir = path.join(rootDir, "tree");
      const metaDir = path.join(rootDir, ".cimedic", "o_chk");
      const tempDir = path.join(rootDir, "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      let out = "";
      const s = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_chk",
        taskId: "t_chk",
        outboxId: "o_chk",
        role: "worker",
        command: process.execPath,
        args: ["-e", script],
        l0Config: { outputLines: 10 },
        onOutput: (c) => {
          if (c.stream === "stdout") out += Buffer.from(c.chunk).toString("utf8");
        },
      });
      await s.release();
      const info = await s.wait();
      const lines = out.split("\n").filter((l) => l.length > 0);
      return { lines, ...(info.l0Exceeded ? { l0Resource: info.l0Exceeded.resource } : {}) };
    }

    // 1. All 15 lines in ONE single write() call
    const singleChunk = await runWithScript(
      'const s = Array.from({length: 15}, (_, i) => "line-" + (i + 1) + "\\n").join(""); process.stdout.write(s); setInterval(() => {}, 1000);',
    );
    // 2. 15 lines emitted one by one
    const multiChunk = await runWithScript(
      'let i = 0; const t = setInterval(() => { i++; process.stdout.write("line-" + i + "\\n"); if (i >= 15) clearInterval(t); }, 10); setInterval(() => {}, 1000);',
    );

    const expectedPrefix = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`);
    expect(singleChunk.l0Resource).toBe("output");
    expect(multiChunk.l0Resource).toBe("output");
    expect(singleChunk.lines).toEqual(expectedPrefix);
    expect(multiChunk.lines).toEqual(expectedPrefix);
  });
});
