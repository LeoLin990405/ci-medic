// D4 unit tests: WorktreeSandbox (C6-FAC-02, C6-INT-03a/b workspace dispose/retain rules).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const SANDBOX_MOD = "src/execution/adapters/sandbox/worktree-sandbox.ts";
const VCS_MOD = "src/execution/adapters/vcs/git-vcs.ts";

interface WorktreeSandboxPort {
  prepare(spec: {
    goalId: string;
    taskId: string;
    outboxId: string;
    baseCommit: string;
    integrationRepoDir?: string;
  }): Promise<{
    workspace: { rootDir: string; treeDir: string; metaDir: string; writeConfinement: "seatbelt" | "none" };
    dispose(opts?: { retainWorkspace?: boolean; retainHintsOnly?: boolean }): Promise<void>;
  }>;
}

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function makeTinyGitRepo(): { repoDir: string; commit: string } {
  const repoDir = makeTmpDir("cimedic-d4-wt-src-");
  const env = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "T",
    GIT_AUTHOR_EMAIL: "t@local",
    GIT_COMMITTER_NAME: "T",
    GIT_COMMITTER_EMAIL: "t@local",
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  };
  spawnSync("git", ["init", "--quiet"], { cwd: repoDir, env });
  fs.writeFileSync(path.join(repoDir, "hello.txt"), "hello\n");
  spawnSync("git", ["add", "-A"], { cwd: repoDir, env });
  spawnSync("git", ["commit", "-m", "init"], { cwd: repoDir, env });
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8", env }).stdout.trim();
  return { repoDir, commit };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("WorktreeSandbox lifecycle and dispose rules (D4)", () => {
  it("C6-FAC-02a: does zero IO on construct, exports tree on prepare, and deletes workspace on normal dispose", async () => {
    const createWorktreeSandbox = await importOrFail<
      (cfg: { dataDir: string; probeSeatbelt?: boolean }, vcs?: unknown) => WorktreeSandboxPort
    >(SANDBOX_MOD, "createWorktreeSandbox");
    const createGitVcs = await importOrFail<() => unknown>(VCS_MOD, "createGitVcs");
    const dataDir = path.join(makeTmpDir("cimedic-d4-wt-"), "data-not-created-yet");
    const { repoDir, commit } = makeTinyGitRepo();

    const sbx = createWorktreeSandbox({ dataDir }, createGitVcs());
    expect(fs.existsSync(dataDir)).toBe(false);

    const prepared = await sbx.prepare({
      goalId: "g_1",
      taskId: "t_1",
      outboxId: "cmd_1",
      baseCommit: commit,
      integrationRepoDir: repoDir,
    });
    expect(fs.existsSync(prepared.workspace.treeDir)).toBe(true);
    expect(fs.existsSync(prepared.workspace.metaDir)).toBe(true);
    expect(fs.readFileSync(path.join(prepared.workspace.treeDir, "hello.txt"), "utf8")).toBe("hello\n");
    expect(fs.existsSync(path.join(prepared.workspace.treeDir, ".git"))).toBe(false);
    expect(["seatbelt", "none"]).toContain(prepared.workspace.writeConfinement);

    await prepared.dispose();
    expect(fs.existsSync(prepared.workspace.rootDir)).toBe(false);
    // Idempotent second dispose
    await prepared.dispose();
  });

  it("C6-INT-03a [b]: retainWorkspace preserves tree/ and .cimedic/ intact on kill_switch", async () => {
    const createWorktreeSandbox = await importOrFail<
      (cfg: { dataDir: string }) => WorktreeSandboxPort
    >(SANDBOX_MOD, "createWorktreeSandbox");
    const dataDir = makeTmpDir("cimedic-d4-wt-ret-");
    const sbx = createWorktreeSandbox({ dataDir });
    const prepared = await sbx.prepare({
      goalId: "g_1",
      taskId: "t_ret",
      outboxId: "cmd_ret",
      baseCommit: "a".repeat(40),
    });
    fs.writeFileSync(path.join(prepared.workspace.metaDir, "worker.pid"), "{}");

    await prepared.dispose({ retainWorkspace: true });
    expect(fs.existsSync(prepared.workspace.rootDir)).toBe(true);
    expect(fs.existsSync(path.join(prepared.workspace.metaDir, "worker.pid"))).toBe(true);
  });

  it("C6-INT-03b: retainHintsOnly removes tree/ while keeping .cimedic/ hints until recovery completes", async () => {
    const createWorktreeSandbox = await importOrFail<
      (cfg: { dataDir: string }) => WorktreeSandboxPort
    >(SANDBOX_MOD, "createWorktreeSandbox");
    const dataDir = makeTmpDir("cimedic-d4-wt-hint-");
    const sbx = createWorktreeSandbox({ dataDir });
    const prepared = await sbx.prepare({
      goalId: "g_1",
      taskId: "t_hint",
      outboxId: "cmd_hint",
      baseCommit: "b".repeat(40),
    });
    fs.writeFileSync(path.join(prepared.workspace.treeDir, "temp.txt"), "x");
    fs.writeFileSync(path.join(prepared.workspace.metaDir, "worker.pid"), "{}");

    await prepared.dispose({ retainHintsOnly: true });
    expect(fs.existsSync(prepared.workspace.treeDir)).toBe(false);
    expect(fs.existsSync(path.join(prepared.workspace.metaDir, "worker.pid"))).toBe(true);

    // Final cleanup after recovery deletes the entire workspace directory
    await prepared.dispose();
    expect(fs.existsSync(prepared.workspace.rootDir)).toBe(false);
  });
});
