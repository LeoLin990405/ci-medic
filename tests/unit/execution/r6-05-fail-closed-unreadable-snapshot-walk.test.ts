// R6-05 (A1-4 / A2-C6): Fail-closed snapshot walk on unreadable directories/entries.
// Must distinguish confirmed ENOENT deletion from unreadable EACCES/EIO/root failures,
// reject incomplete walks with schema-valid out_of_scope markers, and write zero Git objects.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createGitVcs,
  evaluateWorkspaceSnapshot,
} from "../../../src/execution/adapters/vcs/git-vcs.js";
import { validateEvent } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const chmodRestore: Array<{ readonly target: string; readonly mode: number }> = [];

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

async function setupFixtureRepo(): Promise<{
  integrationRepo: string;
  baseCommit: string;
  treeDir: string;
}> {
  const vcs = createGitVcs();
  const sourceDir = makeTmpDir("cimedic-r6-05-src-");
  gitRun(sourceDir, ["init", "--quiet"]);
  fs.mkdirSync(path.join(sourceDir, "src", "sub"), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "src", "keep.ts"), "export const keep = 1;\n");
  fs.writeFileSync(
    path.join(sourceDir, "src", "sub", "important.ts"),
    "export const important = 42;\n",
  );
  gitRun(sourceDir, ["add", "-A"]);
  gitRun(sourceDir, ["commit", "-m", "base fixture"]);
  const baseCommit = gitRun(sourceDir, ["rev-parse", "HEAD"]);

  const integrationRepo = path.join(makeTmpDir("cimedic-r6-05-int-"), "integration.git");
  const treeDir = path.join(makeTmpDir("cimedic-r6-05-tree-"), "tree");
  await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
  await vcs.exportTree(integrationRepo, baseCommit, treeDir);
  return { integrationRepo, baseCommit, treeDir };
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

describe("R6-05: Fail-closed snapshot walk on unreadable directories and entries", () => {
  it("rejects workspace snapshot when an in-scope baseline subdirectory is unreadable (chmod 0o000), writes zero Git objects, emits schema-valid out_of_scope, and never turns it into deletions", async () => {
    const vcs = createGitVcs();
    const { integrationRepo, baseCommit, treeDir } = await setupFixtureRepo();
    const objectsBefore = await vcs.countObjects(integrationRepo);

    const unreadableSubdir = path.join(treeDir, "src", "sub");
    fs.chmodSync(unreadableSubdir, 0o000);
    chmodRestore.push({ target: unreadableSubdir, mode: 0o700 });

    const evalRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });

    expect(evalRes.scopeOk).toBe(false);
    expect(evalRes.entries).toEqual([]);
    expect(evalRes.outOfScope.length).toBeGreaterThan(0);
    expect(evalRes.outOfScope.some((entry) => entry.includes("unreadable"))).toBe(true);
    expect(await vcs.countObjects(integrationRepo)).toBe(objectsBefore);

    // Verify task.evidence constructed from outOfScope passes formal C1 contract schema
    const zeroHex64 = "0".repeat(64);
    const evidenceCheck = validateEvent({
      tenant_id: "default",
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_seq: 1,
      id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      ts: "2026-11-28T08:00:00.000Z",
      type: "task.evidence",
      v: 1,
      actor: "host",
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      causation_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      idem_key: "ev:r6-05",
      payload_sha256: zeroHex64,
      prev_hash: zeroHex64,
      hash: zeroHex64,
      payload: {
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FA1",
        scope_ok: false,
        out_of_scope: evalRes.outOfScope,
        files: [],
        result_commit: null,
        diff_artifact: null,
        worker_report: null,
        argv_artifact: null,
      },
    });
    expect(evidenceCheck.ok).toBe(true);
  });

  it("distinguishes non-ENOENT lstatSync errors (EIO -> fail closed) from genuine ENOENT deletions (allowed within scope)", async () => {
    const vcs = createGitVcs();
    const { integrationRepo, baseCommit, treeDir } = await setupFixtureRepo();
    const targetFile = path.join(treeDir, "src", "sub", "important.ts");

    // 1. Inject non-ENOENT EIO on lstatSync for an in-scope baseline file -> MUST reject snapshot
    const realLstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === targetFile) {
        const err = Object.assign(new Error("EIO: i/o error, lstat"), { code: "EIO" });
        throw err;
      }
      return realLstat(p, opts as fs.StatSyncOptions);
    }) as typeof fs.lstatSync);

    const eioRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });
    expect(eioRes.scopeOk).toBe(false);
    expect(eioRes.entries).toEqual([]);
    expect(eioRes.outOfScope.some((entry) => entry.includes("unreadable"))).toBe(true);

    vi.restoreAllMocks();

    // 2. Genuine ENOENT deletion of an in-scope baseline file still succeeds
    fs.unlinkSync(targetFile);
    const deleteRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });
    expect(deleteRes.scopeOk).toBe(true);
    expect(deleteRes.outOfScope).toEqual([]);
  });

  it("rejects snapshot when treeDir root is missing/unreadable and redacts secrets in unreadable directory names", async () => {
    const vcs = createGitVcs();
    const { integrationRepo, baseCommit, treeDir } = await setupFixtureRepo();

    // Missing root treeDir MUST fail closed (never treat entire baseline repo as deleted!)
    const missingTree = path.join(makeTmpDir("cimedic-r6-05-missing-"), "does-not-exist");
    const missingRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir: missingTree,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
    });
    expect(missingRes.scopeOk).toBe(false);
    expect(missingRes.entries).toEqual([]);

    // Unreadable directory whose name contains a known secret MUST NOT echo raw secret in outOfScope
    const secretVal = "sk-proj-r605secretvalue1234567890";
    const secretDir = path.join(treeDir, "src", `dir_${secretVal}`);
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(secretDir, "a.txt"), "hello\n");
    fs.chmodSync(secretDir, 0o000);
    chmodRestore.push({ target: secretDir, mode: 0o700 });

    const secretRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
      knownSecrets: [secretVal],
    });
    expect(secretRes.scopeOk).toBe(false);
    expect(secretRes.entries).toEqual([]);
    expect(JSON.stringify(secretRes.outOfScope)).not.toContain(secretVal);
  });
});
