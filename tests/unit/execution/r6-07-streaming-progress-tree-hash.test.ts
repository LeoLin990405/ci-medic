// R6-07 (A2-Imp2): Bounded async streaming tree hash for worker.progress sampling.
// Eliminates unbounded fs.readFileSync in git-vcs.ts, enforces strict per-file/total byte budgets
// before reading oversized files (preventing control-poll stalls), and fails closed on unreadable dirs.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  countWorkspaceChangedFiles,
  createGitVcs,
} from "../../../src/execution/adapters/vcs/git-vcs.js";

const tmpDirs: string[] = [];
const chmodRestore: Array<{ readonly target: string; readonly mode: number }> = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function createSparseFile(filePath: string, sizeBytes: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, "w", 0o600);
  try {
    fs.ftruncateSync(fd, sizeBytes);
  } finally {
    fs.closeSync(fd);
  }
}

function gitRun(cwd: string, args: string[], extraEnv?: Record<string, string>): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      ...(extraEnv ?? {}),
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const item of chmodRestore.splice(0).reverse()) {
    try {
      fs.chmodSync(item.target, item.mode);
    } catch {
      // ignore cleanup
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R6-07: Bounded streaming tree hash for progress sampling (no unbounded readFileSync)", () => {
  it("computes exact Git write-tree SHA-1 via bounded 64 KiB streaming WITHOUT calling fs.readFileSync (both vcs.computeTreeHash and computeDirectoryTreeHashSync)", async () => {
    const vcs = createGitVcs();
    const dir = makeTmpDir("cimedic-r6-07-stream-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const ok = true;\n");
    fs.writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });
    // 2 MiB file forces multi-chunk (32 x 64 KiB) streaming while staying within default per-file budget
    const twoMbBuf = Buffer.alloc(2 * 1024 * 1024, 0x61);
    fs.writeFileSync(path.join(dir, "src", "payload.bin"), twoMbBuf);

    // Compute ground-truth Git tree hash using an external bare index
    const verifyRepo = makeTmpDir("cimedic-r6-07-verify-");
    gitRun(verifyRepo, ["init", "--quiet"]);
    const gitEnv = {
      GIT_DIR: path.join(verifyRepo, ".git"),
      GIT_WORK_TREE: dir,
      GIT_INDEX_FILE: path.join(verifyRepo, "idx"),
    };
    gitRun(dir, ["add", "-A", "-f", "."], gitEnv);
    const expectedTreeHash = gitRun(dir, ["write-tree"], gitEnv);

    const readFileSpy = vi.spyOn(fs, "readFileSync");
    const asyncHash = await vcs.computeTreeHash(dir);
    const syncHash = computeDirectoryTreeHashSync(dir);

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(asyncHash).toBe(expectedTreeHash);
    expect(syncHash).toBe(expectedTreeHash);
  });

  it("enforces byte budget on oversized files (64 MiB sparse file) in vcs.computeTreeHash and computeDirectoryTreeHashSync without calling readFileSync or stalling control polling", async () => {
    const vcs = createGitVcs();
    const dir = makeTmpDir("cimedic-r6-07-huge-");
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "small.ts"), "export const x = 1;\n");
    createSparseFile(path.join(dir, "src", "huge-between-l0.bin"), 64 * 1024 * 1024);

    const readFileSpy = vi.spyOn(fs, "readFileSync");

    const t0 = Date.now();
    await expect(vcs.computeTreeHash(dir)).rejects.toThrow(/budget|exceeded|too large/i);
    const elapsedAsync = Date.now() - t0;

    const t1 = Date.now();
    expect(() => computeDirectoryTreeHashSync(dir)).toThrow(/budget|exceeded|too large/i);
    const elapsedSync = Date.now() - t1;

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(elapsedAsync).toBeLessThan(1000);
    expect(elapsedSync).toBeLessThan(1000);
  });

  it("fails closed on unreadable subdirectories and enforces bounded streaming in countWorkspaceChangedFiles on an inflated 64 MiB baseline file", async () => {
    const vcs = createGitVcs();
    const sourceDir = makeTmpDir("cimedic-r6-07-src-");
    gitRun(sourceDir, ["init", "--quiet"]);
    fs.mkdirSync(path.join(sourceDir, "src", "sub"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "src", "app.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(sourceDir, "src", "sub", "keep.ts"), "export const k = 2;\n");
    gitRun(sourceDir, ["add", "-A"]);
    gitRun(sourceDir, ["commit", "-m", "base"]);
    const baseCommit = gitRun(sourceDir, ["rev-parse", "HEAD"]);

    const integrationRepo = path.join(makeTmpDir("cimedic-r6-07-int-"), "integration.git");
    const treeDir = path.join(makeTmpDir("cimedic-r6-07-tree-"), "tree");
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);

    // 1. Inflate an existing baseline file in-place to 64 MiB -> countWorkspaceChangedFiles counts it fast with 0 readFileSync
    createSparseFile(path.join(treeDir, "src", "app.ts"), 64 * 1024 * 1024);
    const readFileSpy = vi.spyOn(fs, "readFileSync");
    const t0 = Date.now();
    const changed = await countWorkspaceChangedFiles({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
    });
    const elapsed = Date.now() - t0;
    expect(readFileSpy).not.toHaveBeenCalled();
    expect(changed).toBe(1);
    expect(elapsed).toBeLessThan(500);

    // 2. Unreadable subdirectory -> both vcs.computeTreeHash and countWorkspaceChangedFiles fail closed
    const subDir = path.join(treeDir, "src", "sub");
    fs.chmodSync(subDir, 0o000);
    chmodRestore.push({ target: subDir, mode: 0o700 });

    await expect(vcs.computeTreeHash(treeDir)).rejects.toThrow();
    await expect(
      countWorkspaceChangedFiles({
        vcs,
        integrationRepoDir: integrationRepo,
        baseCommit,
        treeDir,
      }),
    ).rejects.toThrow(/incomplete/i);
  });
});
