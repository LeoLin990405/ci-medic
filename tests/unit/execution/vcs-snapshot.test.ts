// D4 unit tests: GitVcs host-safe git operations, exportTree (no .git), snapshot judgement
// before writing any git objects (C6-TR-06b), mktree commit bypassing .gitignore (C6-INT-02a/b).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const VCS_MOD = "src/execution/adapters/vcs/git-vcs.ts";

interface TreeEntry {
  readonly path: string;
  readonly hash: string;
  readonly mode: string;
}

interface SnapshotEntry {
  readonly path: string;
  readonly hash: string;
  readonly mode: string;
  readonly sizeBytes: number;
  readonly isSymlink: boolean;
  readonly isBinary: boolean;
  readonly contentBytes: Uint8Array;
}

interface GitVcsPort {
  initIntegrationRepo(integrationRepoDir: string, sourceRepoDir: string, baseCommit: string): Promise<void>;
  exportTree(repoDir: string, commit: string, destDir: string): Promise<void>;
  computeTreeHash(dir: string): Promise<string>;
  listTree(repoDir: string, commit: string): Promise<TreeEntry[]>;
  hashFileNoWrite(filePath: string): Promise<string>;
  commitSnapshot(
    repoDir: string,
    baseCommit: string,
    entries: readonly SnapshotEntry[],
  ): Promise<{ resultCommit: string; diffText: string; files: Array<{ path: string; added: number; removed: number }> }>;
  diffNames(repoDir: string, baseCommit: string, headCommit: string): Promise<string[]>;
  diffText(repoDir: string, baseCommit: string, headCommit: string): Promise<string>;
  countObjects(repoDir: string): Promise<number>;
}

type EvaluateWorkspaceSnapshotFn = (params: {
  vcs: GitVcsPort;
  integrationRepoDir: string;
  baseCommit: string;
  treeDir: string;
  taskScopeGlobs: readonly string[];
  allowedScopeGlobs: readonly string[];
  knownSecrets?: readonly string[];
}) => Promise<{
  scopeOk: boolean;
  outOfScope: string[];
  entries: SnapshotEntry[];
}>;

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function gitRun(cwd: string, args: string[]): string {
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
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function createSampleSourceRepo(): { sourceDir: string; baseCommit: string; baseTreeHash: string } {
  const sourceDir = makeTmpDir("cimedic-d4-src-");
  gitRun(sourceDir, ["init", "--quiet"]);
  fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, "lib"), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, ".gitignore"), "*.log\n");
  fs.writeFileSync(path.join(sourceDir, "src", "cart.ts"), "export const total = (a: number, b: number) => a + b - 1;\n");
  fs.writeFileSync(path.join(sourceDir, "lib", "util.ts"), "export const id = (x: number) => x;\n");
  gitRun(sourceDir, ["add", "-A"]);
  gitRun(sourceDir, ["commit", "-m", "base fixture"]);
  const baseCommit = gitRun(sourceDir, ["rev-parse", "HEAD"]);
  const baseTreeHash = gitRun(sourceDir, ["rev-parse", "HEAD^{tree}"]);
  return { sourceDir, baseCommit, baseTreeHash };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("GitVcs & Snapshot judgement before writing git objects (D4)", () => {
  it("C6-INT-01a: initIntegrationRepo & exportTree create plain workspace without .git while preserving .gitignore", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const vcs = createGitVcs();
    const { sourceDir, baseCommit } = createSampleSourceRepo();
    const integrationRepo = path.join(makeTmpDir("cimedic-d4-int-"), "integration.git");
    const destDir = path.join(makeTmpDir("cimedic-d4-exp-"), "tree");

    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, destDir);

    const rootEntries = fs.readdirSync(destDir);
    expect(rootEntries).not.toContain(".git");
    expect(rootEntries).toContain(".gitignore");
    expect(fs.readFileSync(path.join(destDir, "src", "cart.ts"), "utf8")).toContain("a + b - 1");
    expect(gitRun(sourceDir, ["status", "--porcelain"])).toBe("");
  });

  it("computeTreeHash matches git write-tree byte-for-byte including ignored files, executable bits, and hyphenated siblings", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const vcs = createGitVcs();
    const dir = makeTmpDir("cimedic-d4-hash-");
    fs.mkdirSync(path.join(dir, "foo"), { recursive: true });
    fs.writeFileSync(path.join(dir, "foo-bar"), "hyphen sibling\n");
    fs.writeFileSync(path.join(dir, "foo", "a.txt"), "inside dir\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "*.log\n");
    fs.writeFileSync(path.join(dir, "trace.log"), "ignored by gitignore\n");
    fs.writeFileSync(path.join(dir, "run.sh"), "#!/bin/sh\necho hi\n", { mode: 0o755 });

    const computed = await vcs.computeTreeHash(dir);

    // Compare against git add -A -f + git write-tree in a separate temp git repo
    const verifyRepo = makeTmpDir("cimedic-d4-verify-");
    gitRun(verifyRepo, ["init", "--quiet"]);
    const env = {
      GIT_DIR: path.join(verifyRepo, ".git"),
      GIT_WORK_TREE: dir,
      GIT_INDEX_FILE: path.join(verifyRepo, "idx"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    };
    const addRes = spawnSync("git", ["-C", dir, "add", "-A", "-f", "."], { encoding: "utf8", env });
    expect(addRes.status).toBe(0);
    const wtRes = spawnSync("git", ["-C", dir, "write-tree"], { encoding: "utf8", env });
    expect(wtRes.status).toBe(0);
    expect(computed).toBe(wtRes.stdout.trim());
  });

  it("C6-TR-06a & C6-TR-06b & C6-INT-01b: rejected snapshot (secret or planted .git/hooks) writes zero git objects and never runs hooks", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const evaluateWorkspaceSnapshot = await importOrFail<EvaluateWorkspaceSnapshotFn>(
      VCS_MOD,
      "evaluateWorkspaceSnapshot",
    );
    const vcs = createGitVcs();
    const { sourceDir, baseCommit } = createSampleSourceRepo();
    const integrationRepo = path.join(makeTmpDir("cimedic-d4-int-"), "integration.git");
    const treeDir = path.join(makeTmpDir("cimedic-d4-tree-"), "tree");
    const sentinel = path.join(makeTmpDir("cimedic-d4-sent-"), "hook-ran.txt");

    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);
    const objectsBefore = await vcs.countObjects(integrationRepo);

    // Plant secret K and malicious .git/hooks/post-commit + .git/config
    const secretK = "sk-ant-api03-" + "Z".repeat(40);
    fs.writeFileSync(path.join(treeDir, "src", "config.ts"), `export const key = "${secretK}";\n`);
    fs.mkdirSync(path.join(treeDir, ".git", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(treeDir, ".git", "hooks", "post-commit"),
      `#!/bin/sh\necho pwn > ${sentinel}\n`,
      { mode: 0o755 },
    );
    fs.writeFileSync(
      path.join(treeDir, ".git", "config"),
      `[core]\n\tfsmonitor = sh -c 'echo pwn > ${sentinel}'\n`,
    );

    const judged = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**", "lib/**"],
      knownSecrets: [secretK],
    });

    expect(judged.scopeOk).toBe(false);
    expect(judged.outOfScope).toContain("<secret:src/config.ts>");
    expect(judged.outOfScope).toContain(".git/hooks/post-commit");
    expect(judged.outOfScope).toContain(".git/config");
    expect(fs.existsSync(sentinel)).toBe(false);
    expect(await vcs.countObjects(integrationRepo)).toBe(objectsBefore);
  });

  it("C6-TR-06a [c]: added symlink (internal or external target) is rejected via lstat without following", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const evaluateWorkspaceSnapshot = await importOrFail<EvaluateWorkspaceSnapshotFn>(
      VCS_MOD,
      "evaluateWorkspaceSnapshot",
    );
    const vcs = createGitVcs();
    const { sourceDir, baseCommit } = createSampleSourceRepo();
    const integrationRepo = path.join(makeTmpDir("cimedic-d4-int-"), "integration.git");
    const treeDir = path.join(makeTmpDir("cimedic-d4-tree-"), "tree");

    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);
    const objectsBefore = await vcs.countObjects(integrationRepo);

    fs.symlinkSync("cart.ts", path.join(treeDir, "src", "link-inside.ts"));
    fs.symlinkSync("../../../../etc/passwd", path.join(treeDir, "src", "link-outside.ts"));

    const judged = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });

    expect(judged.scopeOk).toBe(false);
    expect(judged.outOfScope).toContain("src/link-inside.ts");
    expect(judged.outOfScope).toContain("src/link-outside.ts");
    expect(await vcs.countObjects(integrationRepo)).toBe(objectsBefore);
  });

  it("C6-INT-02a: accepted snapshot commits via git mktree including ignored files and verifies ls-tree equals snapshot", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const evaluateWorkspaceSnapshot = await importOrFail<EvaluateWorkspaceSnapshotFn>(
      VCS_MOD,
      "evaluateWorkspaceSnapshot",
    );
    const vcs = createGitVcs();
    const { sourceDir, baseCommit } = createSampleSourceRepo();
    const integrationRepo = path.join(makeTmpDir("cimedic-d4-int-"), "integration.git");
    const treeDir = path.join(makeTmpDir("cimedic-d4-tree-"), "tree");

    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);

    // Edit src/cart.ts and add ignored src/trace.log
    fs.writeFileSync(path.join(treeDir, "src", "cart.ts"), "export const total = (a: number, b: number) => a + b;\n");
    fs.writeFileSync(path.join(treeDir, "src", "trace.log"), "debug trace\n");

    const judged = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });
    expect(judged.scopeOk).toBe(true);

    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, judged.entries);
    expect(committed.resultCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.resultCommit).not.toBe(baseCommit);

    const parent = gitRun(integrationRepo, ["rev-parse", `${committed.resultCommit}^`]);
    expect(parent).toBe(baseCommit);

    const lsTree = await vcs.listTree(integrationRepo, committed.resultCommit);
    expect(lsTree.map((e) => e.path)).toContain("src/trace.log");
    expect(committed.diffText).toContain("src/cart.ts");
    expect(committed.diffText).toContain("src/trace.log");
    expect(committed.files.map((f) => f.path).sort()).toEqual(["src/cart.ts", "src/trace.log"]);
  }, 20_000);

  it("C6-INT-02b: step 2 exports from step 1 integration commit and commits with parent === step 1 commit", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const evaluateWorkspaceSnapshot = await importOrFail<EvaluateWorkspaceSnapshotFn>(
      VCS_MOD,
      "evaluateWorkspaceSnapshot",
    );
    const vcs = createGitVcs();
    const { sourceDir, baseCommit } = createSampleSourceRepo();
    const integrationRepo = path.join(makeTmpDir("cimedic-d4-int-"), "integration.git");
    const tree1 = path.join(makeTmpDir("cimedic-d4-s1-"), "tree");
    const tree2 = path.join(makeTmpDir("cimedic-d4-s2-"), "tree");

    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, tree1);
    fs.writeFileSync(path.join(tree1, "src", "cart.ts"), "export const total = (a: number, b: number) => a + b;\n");
    const j1 = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir: tree1,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**", "lib/**"],
    });
    const c1 = await vcs.commitSnapshot(integrationRepo, baseCommit, j1.entries);

    await vcs.exportTree(integrationRepo, c1.resultCommit, tree2);
    expect(fs.readFileSync(path.join(tree2, "src", "cart.ts"), "utf8")).toContain("a + b;");
    fs.writeFileSync(path.join(tree2, "lib", "util.ts"), "export const id = (x: number) => x + 0;\n");
    const j2 = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit: c1.resultCommit,
      treeDir: tree2,
      taskScopeGlobs: ["lib/**"],
      allowedScopeGlobs: ["src/**", "lib/**"],
    });
    expect(j2.scopeOk).toBe(true);
    const c2 = await vcs.commitSnapshot(integrationRepo, c1.resultCommit, j2.entries);
    expect(gitRun(integrationRepo, ["rev-parse", `${c2.resultCommit}^`])).toBe(c1.resultCommit);
  }, 20_000);

  it("C6-TR-06c: empty change returns resultCommit === baseCommit and empty diff with no new objects", async () => {
    const createGitVcs = await importOrFail<() => GitVcsPort>(VCS_MOD, "createGitVcs");
    const evaluateWorkspaceSnapshot = await importOrFail<EvaluateWorkspaceSnapshotFn>(
      VCS_MOD,
      "evaluateWorkspaceSnapshot",
    );
    const vcs = createGitVcs();
    const { sourceDir, baseCommit } = createSampleSourceRepo();
    const integrationRepo = path.join(makeTmpDir("cimedic-d4-int-"), "integration.git");
    const treeDir = path.join(makeTmpDir("cimedic-d4-noop-"), "tree");

    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);
    const objectsBefore = await vcs.countObjects(integrationRepo);

    const judged = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });
    expect(judged.scopeOk).toBe(true);
    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, judged.entries);
    expect(committed.resultCommit).toBe(baseCommit);
    expect(committed.diffText).toBe("");
    expect(committed.files).toEqual([]);
    expect(await vcs.countObjects(integrationRepo)).toBe(objectsBefore);
  }, 20_000);
});
