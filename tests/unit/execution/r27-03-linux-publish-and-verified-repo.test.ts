// R27-03: a bare directory left by an interrupted init is not a ready integration
// repo. Reuse requires a verified commit, so the next start can initialize again.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R27",
  GIT_AUTHOR_EMAIL: "r27@local",
  GIT_COMMITTER_NAME: "R27",
  GIT_COMMITTER_EMAIL: "r27@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr || `git ${args.join(" ")} failed`);
  return (res.stdout ?? "").trim();
}

describe("R27-03 verified integration repo readiness", () => {
  it("does not treat a bare interrupted directory as a ready integration repo", () => {
    const dataDir = makeTempDir("cimedic-r27-03-bare-");
    const runtime = createFsExecutionRuntime(dataDir);
    const goalId = "g_r27_03_bare";
    fs.mkdirSync(runtime.integrationRepoDirForGoal(goalId), { recursive: true, mode: 0o700 });
    expect(runtime.hasIntegrationRepo(goalId)).toBe(false);
  });

  it("reuses the repo only after the base commit is actually present", async () => {
    const root = makeTempDir("cimedic-r27-03-commit-");
    const dataDir = path.join(root, "data");
    const sourceDir = path.join(root, "src");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const v = 1;\n");
    runGit(sourceDir, ["init", "--quiet"]);
    runGit(sourceDir, ["add", "-A"]);
    runGit(sourceDir, ["commit", "-m", "base"]);
    const baseCommit = runGit(sourceDir, ["rev-parse", "HEAD"]);
    const goalId = "g_r27_03_commit";
    const runtime = createFsExecutionRuntime(dataDir);
    const repo = runtime.integrationRepoDirForGoal(goalId);
    fs.mkdirSync(repo, { recursive: true, mode: 0o700 });
    expect(runtime.hasIntegrationRepo(goalId, baseCommit)).toBe(false);
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(repo, sourceDir, baseCommit);
    expect(runtime.hasIntegrationRepo(goalId, baseCommit)).toBe(true);
  }, 30_000);
});
