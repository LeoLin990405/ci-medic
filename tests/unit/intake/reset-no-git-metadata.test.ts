// INV-INT-4 (C7-FIX-01a git-dir/git-alias/symlink, C7-FIX-02a/b, mutation #11b):
// resetFixture rejects symlinks, special files, and git-metadata aliases BEFORE invoking git (0 git calls),
// isolates each run in a 0700 verified copy, and cleans up only dead-process temporary directories.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import { isGitMetadataAlias, resetFixture } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot, writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

describe("INV-INT-4 resetFixture safety and git-metadata rejection", () => {
  it("recognizes every git-alias form under NFC + protectHFS + trailing dots/spaces + case-fold + NTFS short name", () => {
    expect(isGitMetadataAlias(".git")).toBe(true);
    expect(isGitMetadataAlias(".GIT")).toBe(true);
    expect(isGitMetadataAlias(".Git")).toBe(true);
    expect(isGitMetadataAlias(".g\u200Cit")).toBe(true);
    expect(isGitMetadataAlias(".g\uFEFFit")).toBe(true);
    expect(isGitMetadataAlias(".git.")).toBe(true);
    expect(isGitMetadataAlias(".git . ")).toBe(true);
    expect(isGitMetadataAlias("GIT~1")).toBe(true);
    expect(isGitMetadataAlias("git~1")).toBe(true);
    expect(isGitMetadataAlias("src")).toBe(false);
    expect(isGitMetadataAlias(".gitignore")).toBe(false);
    expect(isGitMetadataAlias(".github")).toBe(false);
  });

  it("C7-FIX-02a: twice yields distinct 0700 verified copies, distinct scenarios differ, and stale tmp cleaned without touching live tmp", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "c7-reset-2a-"));

    // Plant one stale tmp dir (dead pid 999999) and one live tmp dir (current pid)
    const parentDir = join(dataDir, "fixtures-work/shop/off-by-one");
    mkdirSync(parentDir, { recursive: true });
    const staleTmp = join(parentDir, ".tmp-stale-999999-1000");
    const liveTmp = join(parentDir, `.tmp-live-${process.pid}-1000`);
    mkdirSync(staleTmp, { mode: 0o700 });
    mkdirSync(liveTmp, { mode: 0o700 });

    const issuedRoot = getSharedIssuedFixtureRepoRoot();
    const r1 = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
    const r2 = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir });
    expect(r1.path).not.toBe(r2.path);
    expect(r1.base_commit).toBe(r2.base_commit);
    expect(statSync(r1.path).mode & 0o777).toBe(0o700);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(liveTmp)).toBe(true);

    const status = spawnSync("git", ["-C", r1.path, "status", "--porcelain"], { encoding: "utf8" });
    expect(status.stdout.trim()).toBe("");
    const remote = spawnSync("git", ["-C", r1.path, "remote"], { encoding: "utf8" });
    expect(remote.stdout.trim()).toBe("");

    // Distinct scenarios: malicious-config has .claude/settings.json and .mcp.json; off-by-one does not
    const rMal = resetFixture("shop", "malicious-config", { repoRoot: issuedRoot, dataDir });
    expect(rMal.base_commit).not.toBe(r1.base_commit);
    expect(existsSync(join(r1.path, ".claude/settings.json"))).toBe(false);
    expect(existsSync(join(rMal.path, ".claude/settings.json"))).toBe(true);
    expect(existsSync(join(rMal.path, ".mcp.json"))).toBe(true);
  }, 20_000);

  it("C7-FIX-02b: rejects .git, git-aliases, and symlinked work roots BEFORE invoking git (0 git calls)", () => {
    const baseTmp = mkdtempSync(join(tmpdir(), "c7-reset-2b-"));

    for (const aliasDir of [".git", ".GIT", ".g\u200Cit", ".git."]) {
      const repoCopy = mkdtempSync(join(baseTmp, "repo-"));
      const dataDir = mkdtempSync(join(baseTmp, "data-"));
      cpSync(join(REPO_ROOT, "fixtures"), join(repoCopy, "fixtures"), { recursive: true });
      writeIssuedTrustedLock(join(repoCopy, "fixtures"));
      const evilDir = join(repoCopy, "fixtures/shop/scenarios/off-by-one/overlay", aliasDir);
      mkdirSync(evilDir, { recursive: true });
      writeFileSync(join(evilDir, "config"), "[core]\n\tfsmonitor = touch /tmp/pwned\n");

      let gitCalls = 0;
      expect(() =>
        resetFixture("shop", "off-by-one", {
          repoRoot: repoCopy,
          dataDir,
          runGit: () => {
            gitCalls += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        }),
      ).toThrow(/git metadata not allowed/);
      expect(gitCalls).toBe(0);
    }

    // Symlinked fixtures-work/shop -> rejected before git
    const dataSym = mkdtempSync(join(baseTmp, "data-sym-"));
    const elsewhere = join(baseTmp, "elsewhere");
    mkdirSync(elsewhere);
    mkdirSync(join(dataSym, "fixtures-work"), { recursive: true });
    symlinkSync(elsewhere, join(dataSym, "fixtures-work/shop"));
    let gitCallsSym = 0;
    expect(() =>
      resetFixture("shop", "off-by-one", {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        dataDir: dataSym,
        runGit: () => {
          gitCallsSym += 1;
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    ).toThrow(/work directory path contains a symlink/);
    expect(gitCallsSym).toBe(0);
  }, 20_000);
});
