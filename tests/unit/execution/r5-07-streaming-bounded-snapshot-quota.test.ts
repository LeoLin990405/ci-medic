// R5-07 (A2 C6 / C6-TR-06a[e,j] / D-4):
// evaluateWorkspaceSnapshot & countWorkspaceChangedFiles MUST check file count, lstatSync file size,
// and cumulative snapshot quota via bounded streaming reads BEFORE holding full file buffers in memory,
// returning rejection evidence cleanly with entries: [] and 0 new Git objects when limits are exceeded.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countWorkspaceChangedFiles,
  createGitVcs,
  evaluateWorkspaceSnapshot,
} from "../../../src/execution/adapters/vcs/git-vcs.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function countGitObjects(gitDir: string): number {
  const objDir = path.join(gitDir, "objects");
  if (!fs.existsSync(objDir)) return 0;
  let count = 0;
  for (const sub of fs.readdirSync(objDir)) {
    if (sub.length !== 2) continue;
    const full = path.join(objDir, sub);
    if (fs.statSync(full).isDirectory()) {
      count += fs.readdirSync(full).length;
    }
  }
  return count;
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

function initIntegrationRepoWithBase(): {
  root: string;
  integrationRepo: string;
  treeDir: string;
  baseCommit: string;
} {
  const root = makeTempDir("cimedic-r5-07-");
  const srcRepo = path.join(root, "src-repo");
  const integrationRepo = path.join(root, "integration.git");
  const treeDir = path.join(root, "tree");
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(srcRepo, "src/app.ts"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "src/keep.ts"), "export const keep = true;\n", "utf8");

  runGit(srcRepo, ["init", "-q"]);
  runGit(srcRepo, ["add", "."]);
  runGit(srcRepo, ["commit", "-q", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);

  runGit(root, ["clone", "--bare", "-q", srcRepo, integrationRepo]);
  fs.mkdirSync(treeDir, { recursive: true });
  return { root, integrationRepo, treeDir, baseCommit };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("R5-07: Streaming metadata + bounded read quota check in git-vcs.ts (A2 C6)", () => {
  it("rejects an added 64 MiB sparse file via lstat metadata WITHOUT calling readFileSync or retaining buffers, with 0 new Git objects", async () => {
    const { integrationRepo, treeDir, baseCommit } = initIntegrationRepoWithBase();
    const vcs = createGitVcs();
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);

    const hugeFile = path.join(treeDir, "src/huge.bin");
    createSparseFile(hugeFile, 64 * 1024 * 1024);

    const objectsBefore = countGitObjects(integrationRepo);
    const readFileSpy = vi.spyOn(fs, "readFileSync");

    const evalRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });

    const hugeReadCalls = readFileSpy.mock.calls.filter((call) => String(call[0]).includes("huge.bin"));
    expect(hugeReadCalls).toHaveLength(0);
    expect(evalRes.scopeOk).toBe(false);
    expect(evalRes.outOfScope).toContain("<limits:file_size/src/huge.bin>");
    // Rejected snapshot MUST NOT retain file buffers in memory
    const retainedBytes = evalRes.entries.reduce((sum, e) => sum + e.contentBytes.byteLength, 0);
    expect(retainedBytes).toBe(0);
    expect(countGitObjects(integrationRepo)).toBe(objectsBefore);
  });

  it("rejects >500 changed files and >50 MiB cumulative changed size with 0 retained buffers and 0 new Git objects", async () => {
    // 1. > 500 changed files
    {
      const { integrationRepo, treeDir, baseCommit } = initIntegrationRepoWithBase();
      const vcs = createGitVcs();
      await vcs.exportTree(integrationRepo, baseCommit, treeDir);

      for (let i = 0; i < 505; i += 1) {
        fs.writeFileSync(path.join(treeDir, `src/f_${String(i).padStart(4, "0")}.ts`), `export const n = ${i};\n`, "utf8");
      }

      const objectsBefore = countGitObjects(integrationRepo);
      const readFileSpy = vi.spyOn(fs, "readFileSync");
      const evalRes = await evaluateWorkspaceSnapshot({
        vcs,
        integrationRepoDir: integrationRepo,
        baseCommit,
        treeDir,
        taskScopeGlobs: ["src/**"],
        allowedScopeGlobs: ["src/**"],
      });

      expect(readFileSpy).not.toHaveBeenCalled();
      expect(evalRes.scopeOk).toBe(false);
      expect(evalRes.outOfScope).toContain("<limits:file_count>");
      const retainedBytes = evalRes.entries.reduce((sum, e) => sum + e.contentBytes.byteLength, 0);
      expect(retainedBytes).toBe(0);
      expect(countGitObjects(integrationRepo)).toBe(objectsBefore);
    }

    // 2. > 50 MiB cumulative size (52 files x 1,024,000 bytes = 53,248,000 bytes > 52,428,800)
    {
      const { integrationRepo, treeDir, baseCommit } = initIntegrationRepoWithBase();
      const vcs = createGitVcs();
      await vcs.exportTree(integrationRepo, baseCommit, treeDir);

      for (let i = 0; i < 52; i += 1) {
        createSparseFile(path.join(treeDir, `src/chunk_${String(i).padStart(2, "0")}.bin`), 1_024_000);
      }

      const objectsBefore = countGitObjects(integrationRepo);
      const readFileSpy = vi.spyOn(fs, "readFileSync");
      const evalRes = await evaluateWorkspaceSnapshot({
        vcs,
        integrationRepoDir: integrationRepo,
        baseCommit,
        treeDir,
        taskScopeGlobs: ["src/**"],
        allowedScopeGlobs: ["src/**"],
      });

      expect(readFileSpy).not.toHaveBeenCalled();
      expect(evalRes.scopeOk).toBe(false);
      expect(evalRes.outOfScope).toContain("<limits:total_size>");
      const retainedBytes = evalRes.entries.reduce((sum, e) => sum + e.contentBytes.byteLength, 0);
      expect(retainedBytes).toBe(0);
      expect(countGitObjects(integrationRepo)).toBe(objectsBefore);
    }
  }, 15000);

  it("commits valid in-scope changes cleanly without retaining unchanged base file buffers and counts changes via streaming", async () => {
    const { integrationRepo, treeDir, baseCommit } = initIntegrationRepoWithBase();
    const vcs = createGitVcs();
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);

    fs.writeFileSync(path.join(treeDir, "src/app.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(treeDir, "src/added.ts"), "export const added = 1;\n", "utf8");

    const readFileSpy = vi.spyOn(fs, "readFileSync");
    const changedCount = await countWorkspaceChangedFiles({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
    });
    expect(changedCount).toBe(2);

    const evalRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });

    expect(readFileSpy).not.toHaveBeenCalled();
    expect(evalRes.scopeOk).toBe(true);
    // Unchanged base file (src/keep.ts) does NOT need its bytes retained in memory
    const keepEntry = evalRes.entries.find((e) => e.path === "src/keep.ts");
    expect(keepEntry).toBeDefined();
    expect(keepEntry?.contentBytes.byteLength).toBe(0);

    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, evalRes.entries);
    expect(committed.resultCommit).not.toBe(baseCommit);
    expect(committed.files.map((f) => f.path).sort()).toEqual(["src/added.ts", "src/app.ts"]);
    const committedTree = await vcs.listTree(integrationRepo, committed.resultCommit);
    expect(committedTree.map((e) => e.path).sort()).toEqual(["src/added.ts", "src/app.ts", "src/keep.ts"]);
  });
});
