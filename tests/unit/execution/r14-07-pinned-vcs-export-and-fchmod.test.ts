// R14-07 (Auditor 2 #7 / C6-INT-01, C6-TR-09, INV-TR-4):
// 1. git-vcs.ts exportTree MUST fetch git blob bytes BEFORE pinning the destination directory chain
//    (eliminating the synchronous git-spawn TOCTOU window between ancestor validation and file creation),
//    open/create each file strictly inside a descriptor-pinned parent directory (O_DIRECTORY | O_NOFOLLOW),
//    and apply executable/regular permissions via fchmodSync(fd, mode) BEFORE closeSync(fd) — ZERO path-based chmodSync!
// 2. Both ancestor directory symlink substitution AND leaf symlink substitution MUST be rejected, leaving
//    external sentinel files' contents AND permissions (0o600) 100% untouched.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function git(cwd: string, args: readonly string[]): string {
  const res = spawnSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function makeFixtureRepoWithExec(): { readonly repoDir: string; readonly commit: string } {
  const repoDir = makeTempDir("cimedic-r14-07-repo-");
  git(repoDir, ["init", "-b", "main"]);
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "app.ts"), "export const ok = true;\n", "utf8");
  const scriptPath = path.join(repoDir, "bin", "run.sh");
  fs.writeFileSync(scriptPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
  fs.chmodSync(scriptPath, 0o755);
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial"]);
  const commit = git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, commit };
}

describe("R14-07: Descriptor-pinned git-vcs exportTree with fchmodSync and zero path-based chmodSync", () => {
  it("exports executable (100755) and regular (100644) files via descriptor-pinned parent dirfd + fchmodSync with ZERO path-based chmodSync calls and cat-file BEFORE dir pinning (A2 #7)", async () => {
    const { repoDir, commit } = makeFixtureRepoWithExec();
    const destDir = path.join(makeTempDir("cimedic-r14-07-dest-"), "out");

    const chmodSpy = vi.spyOn(fs, "chmodSync");
    const fchmodSpy = vi.spyOn(fs, "fchmodSync");

    const vcs = createGitVcs();
    await vcs.exportTree(repoDir, commit, destDir);

    // Executable bit MUST be applied via fchmodSync on the open FD, with ZERO path-based chmodSync calls!
    expect(chmodSpy).not.toHaveBeenCalled();
    expect(fchmodSpy).toHaveBeenCalled();
    expect(fs.statSync(path.join(destDir, "bin", "run.sh")).mode & 0o777).toBe(0o755);
    expect(fs.statSync(path.join(destDir, "src", "app.ts")).mode & 0o777).toBe(0o644);
    expect(fs.readFileSync(path.join(destDir, "bin", "run.sh"), "utf8")).toBe("#!/bin/sh\necho ok\n");

    // Verify source structure: exportTree fetches git blob BEFORE descriptor-pinned write, and NEVER calls fs.chmodSync!
    const vcsSrc = fs.readFileSync(path.resolve("src/execution/adapters/vcs/git-vcs.ts"), "utf8");
    const exportStart = vcsSrc.indexOf("async exportTree(");
    const exportEnd = vcsSrc.indexOf("async computeTreeHash(", exportStart);
    expect(exportStart).toBeGreaterThan(0);
    expect(exportEnd).toBeGreaterThan(exportStart);
    const exportBody = vcsSrc.slice(exportStart, exportEnd);
    expect(exportBody).not.toContain("chmodSync(");
    const catFileIdx = exportBody.indexOf('"cat-file"');
    const pinnedWriteIdx = exportBody.indexOf("writeExclusivePinnedFileWithin");
    expect(catFileIdx).toBeGreaterThan(0);
    expect(pinnedWriteIdx).toBeGreaterThan(catFileIdx);
  });

  it("rejects ancestor directory symlink replacement AND leaf symlink replacement, leaving external sentinel contents AND 0o600 permissions completely untouched (A2 #7)", async () => {
    const { repoDir, commit } = makeFixtureRepoWithExec();
    const vcs = createGitVcs();

    // Subcase A: Ancestor directory `bin` replaced with a symlink to external directory holding sentinel `run.sh` (0o600)
    {
      const root = makeTempDir("cimedic-r14-07-anc-");
      const outsideDir = path.join(root, "outside");
      const destDir = path.join(root, "dest");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(destDir, { recursive: true });
      const sentinel = path.join(outsideDir, "run.sh");
      fs.writeFileSync(sentinel, "EXTERNAL_SENTINEL_ANCESTOR", { mode: 0o600 });
      fs.chmodSync(sentinel, 0o600);
      fs.symlinkSync(outsideDir, path.join(destDir, "bin"));

      await expect(vcs.exportTree(repoDir, commit, destDir)).rejects.toThrow();
      expect(fs.readFileSync(sentinel, "utf8")).toBe("EXTERNAL_SENTINEL_ANCESTOR");
      expect(fs.statSync(sentinel).mode & 0o777).toBe(0o600);
    }

    // Subcase B: Leaf file `bin/run.sh` replaced with a symlink to external sentinel file (0o600)
    {
      const root = makeTempDir("cimedic-r14-07-leaf-");
      const outsideDir = path.join(root, "outside");
      const destDir = path.join(root, "dest");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(path.join(destDir, "bin"), { recursive: true });
      const sentinel = path.join(outsideDir, "sentinel.sh");
      fs.writeFileSync(sentinel, "EXTERNAL_SENTINEL_LEAF", { mode: 0o600 });
      fs.chmodSync(sentinel, 0o600);
      fs.symlinkSync(sentinel, path.join(destDir, "bin", "run.sh"));

      await expect(vcs.exportTree(repoDir, commit, destDir)).rejects.toThrow();
      expect(fs.readFileSync(sentinel, "utf8")).toBe("EXTERNAL_SENTINEL_LEAF");
      expect(fs.statSync(sentinel).mode & 0o777).toBe(0o600);
    }

    // Subcase C: Direct descriptor-pinned writeExclusivePinnedFileWithin rejects ancestor & leaf symlinks with sentinel intact
    const safeFsMod = (await import("../../../src/execution/adapters/fs/safe-fs.js")) as {
      writeExclusivePinnedFileWithin?: (
        trustedRoot: string,
        filePath: string,
        bytes: Uint8Array,
        mode: number,
      ) => void;
    };
    expect(typeof safeFsMod.writeExclusivePinnedFileWithin).toBe("function");
    {
      const root = makeTempDir("cimedic-r14-07-pinned-");
      const outsideDir = path.join(root, "outside");
      const destDir = path.join(root, "dest");
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.mkdirSync(destDir, { recursive: true });
      const sentinel = path.join(outsideDir, "run.sh");
      fs.writeFileSync(sentinel, "EXTERNAL_PINNED_SENTINEL", { mode: 0o600 });
      fs.chmodSync(sentinel, 0o600);
      fs.symlinkSync(outsideDir, path.join(destDir, "bin"));

      expect(() =>
        safeFsMod.writeExclusivePinnedFileWithin!(
          destDir,
          path.join(destDir, "bin", "run.sh"),
          Buffer.from("OVERWRITE_ATTEMPT", "utf8"),
          0o755,
        ),
      ).toThrow();
      expect(fs.readFileSync(sentinel, "utf8")).toBe("EXTERNAL_PINNED_SENTINEL");
      expect(fs.statSync(sentinel).mode & 0o777).toBe(0o600);
    }
  });
});
