// R18-04 (Auditor 2 #4 / C6-INT-01, C6-INT-02, D-2, INV-TR-4):
// Host Git initialization, fetch, and snapshot commit MUST:
// 1. Bind the bare repository path under `<dataDir>/repos` via no-symlink ancestor traversal (`lstat` chain).
// 2. Verify valid bare repository layout (`HEAD`, `objects`, `refs`, `config` non-symlink, `core.bare=true`,
//    no `core.hooksPath` / `core.fsmonitor` / `[include]` / `objects/info/alternates` / `.git`).
// 3. Run git with isolated config env (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`).
// 4. Pin `(dev, ino)` of the bare repository directory (and `objects/`) before & after init/fetch/commit so
//    path-swap or symlink attacks replacing `<dataDir>/repos/<repo>` with an external bare repo fail closed
//    with ZERO writes to the external object store.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { SnapshotEntry } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

const GIT_TEST_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@local",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@local",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function runGit(args: readonly string[], cwd?: string): string {
  const res = spawnSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    env: GIT_TEST_ENV,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function createSourceRepo(): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir("cimedic-r18-04-src-");
  runGit(["init", "--quiet"], sourceDir);
  fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
  runGit(["add", "."], sourceDir);
  runGit(["commit", "--quiet", "-m", "init"], sourceDir);
  const baseCommit = runGit(["rev-parse", "HEAD"], sourceDir);
  return { sourceDir, baseCommit };
}

function makeBlobEntry(relPath: string, content: string): SnapshotEntry {
  const bytes = Buffer.from(content, "utf8");
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  const hash = createHash("sha1").update(header).update(bytes).digest("hex");
  return {
    path: relPath,
    mode: "100644",
    hash,
    sizeBytes: bytes.byteLength,
    isSymlink: false,
    contentBytes: new Uint8Array(bytes),
  };
}

function listAllFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur: string, rel: string): void => {
    for (const name of fs.readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const nextRel = rel ? `${rel}/${name}` : name;
      let st: ReturnType<typeof fs.lstatSync>;
      try {
        st = fs.lstatSync(full);
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") continue;
        throw err;
      }
      if (st.isDirectory()) walk(full, nextRel);
      else out.push(nextRel);
    }
  };
  walk(dir, "");
  return out;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R18-04: Pin host Git bare repository identity, layout, and config isolation under <dataDir>/repos", () => {
  it("fails closed with 0 writes to an external bare object store when <dataDir>/repos/<repo> is replaced by a symlink (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r18-04-symlink-");
    const dataDir = path.join(root, "data");
    const reposDir = path.join(dataDir, "repos");
    fs.mkdirSync(reposDir, { recursive: true, mode: 0o700 });

    const { sourceDir, baseCommit } = createSourceRepo();

    // External bare repo outside <dataDir>/repos!
    const externalBare = path.join(root, "external-victim.git");
    runGit(["init", "--bare", "--quiet", externalBare]);
    // Pre-seed baseCommit into externalBare so commitSnapshot would otherwise succeed if symlink weren't blocked!
    runGit([`--git-dir=${externalBare}`, "fetch", "--quiet", sourceDir, "HEAD:refs/heads/main"]);
    const externalObjectsBefore = listAllFilesRecursive(path.join(externalBare, "objects"));

    // Replace <dataDir>/repos/g_swap.git with a symlink pointing to externalBare!
    const swappedRepoPath = path.join(reposDir, "g_swap.git");
    fs.symlinkSync(externalBare, swappedRepoPath);

    const vcs = createGitVcs({ dataDir });
    const modifiedEntries = [makeBlobEntry("src/index.ts", "export const v = 999;\n")];

    // 1. initIntegrationRepo MUST reject the symlinked bare repo with 0 writes to externalBare/objects!
    await expect(vcs.initIntegrationRepo(swappedRepoPath, sourceDir, baseCommit)).rejects.toThrow(/symlink|bare|repo|escape/i);
    expect(listAllFilesRecursive(path.join(externalBare, "objects"))).toEqual(externalObjectsBefore);

    // 2. commitSnapshot MUST reject the symlinked bare repo with 0 writes to externalBare/objects!
    await expect(vcs.commitSnapshot(swappedRepoPath, baseCommit, modifiedEntries)).rejects.toThrow(/symlink|bare|repo|escape/i);
    expect(listAllFilesRecursive(path.join(externalBare, "objects"))).toEqual(externalObjectsBefore);

    // 3. Symlinking <dataDir>/repos itself to an external directory MUST also fail closed with 0 writes!
    const dataDir2 = path.join(root, "data2");
    fs.mkdirSync(dataDir2, { recursive: true, mode: 0o700 });
    const extReposDir = path.join(root, "external-repos");
    fs.mkdirSync(extReposDir, { recursive: true });
    fs.symlinkSync(extReposDir, path.join(dataDir2, "repos"));
    const vcs2 = createGitVcs({ dataDir: dataDir2 });
    await expect(
      vcs2.initIntegrationRepo(path.join(dataDir2, "repos", "g_anc.git"), sourceDir, baseCommit),
    ).rejects.toThrow(/symlink|escape/i);
    expect(fs.readdirSync(extReposDir)).toEqual([]);
  });

  it("detects (dev, ino) directory replacement AND symlinked objects/ between initIntegrationRepo and commitSnapshot with 0 writes to swapped external object store (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r18-04-inoswap-");
    const dataDir = path.join(root, "data");
    const integrationRepo = path.join(dataDir, "repos", "g_pinned.git");
    const { sourceDir, baseCommit } = createSourceRepo();
    const vcs = createGitVcs({ dataDir });

    // Legitimate init pins (dev, ino) of integrationRepo and integrationRepo/objects!
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);

    // Clone the bare repo to a brand-new external directory (different inode!) and swap it into integrationRepo path!
    const backupRepo = path.join(root, "legit-backup.git");
    const swappedExternal = path.join(root, "swapped-external.git");
    fs.cpSync(integrationRepo, swappedExternal, { recursive: true });
    const swappedObjectsBefore = listAllFilesRecursive(path.join(swappedExternal, "objects"));

    fs.renameSync(integrationRepo, backupRepo);
    fs.renameSync(swappedExternal, integrationRepo);

    const modifiedEntries = [makeBlobEntry("src/index.ts", "export const v = 42;\n")];

    // commitSnapshot MUST detect the (dev, ino) swap and fail closed with ZERO writes to the swapped object store!
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/pin|identity|swap|inode|mismatch/i);
    expect(listAllFilesRecursive(path.join(integrationRepo, "objects"))).toEqual(swappedObjectsBefore);

    // Restore original repo, then swap ONLY integrationRepo/objects to a symlink -> external objects!
    fs.renameSync(integrationRepo, swappedExternal);
    fs.renameSync(backupRepo, integrationRepo);
    const extObjects = path.join(root, "ext-objects");
    fs.cpSync(path.join(integrationRepo, "objects"), extObjects, { recursive: true });
    const extObjectsBefore = listAllFilesRecursive(extObjects);
    fs.rmSync(path.join(integrationRepo, "objects"), { recursive: true, force: true });
    fs.symlinkSync(extObjects, path.join(integrationRepo, "objects"));

    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/symlink|objects|pin|bare/i);
    expect(listAllFilesRecursive(extObjects)).toEqual(extObjectsBefore);
  });

  it("rejects poisoned bare repo config (core.hooksPath, core.fsmonitor, core.bare=false, [include]), objects/info/alternates, and paths outside <dataDir>/repos (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r18-04-config-");
    const dataDir = path.join(root, "data");
    const integrationRepo = path.join(dataDir, "repos", "g_cfg.git");
    const { sourceDir, baseCommit } = createSourceRepo();
    const vcs = createGitVcs({ dataDir });
    const modifiedEntries = [makeBlobEntry("src/index.ts", "export const v = 7;\n")];

    // 1. Path outside <dataDir>/repos MUST be rejected with 0 writes!
    const outsideBare = path.join(root, "outside.git");
    await expect(vcs.initIntegrationRepo(outsideBare, sourceDir, baseCommit)).rejects.toThrow(/escape|repos|outside|within/i);
    expect(fs.existsSync(outsideBare)).toBe(false);

    // Legitimate init inside <dataDir>/repos
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const configPath = path.join(integrationRepo, "config");
    const origConfig = fs.readFileSync(configPath, "utf8");
    const objectsBefore = listAllFilesRecursive(path.join(integrationRepo, "objects"));

    // 2. Inject core.hooksPath into local repo config -> MUST fail closed with 0 writes!
    fs.writeFileSync(configPath, `${origConfig}\n\thooksPath = /tmp/evil-hooks\n`, "utf8");
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/hooksPath|config|forbidden/i);
    expect(listAllFilesRecursive(path.join(integrationRepo, "objects"))).toEqual(objectsBefore);

    // 3. Inject core.fsmonitor into local repo config -> MUST fail closed with 0 writes!
    fs.writeFileSync(configPath, `${origConfig}\n\tfsmonitor = /tmp/evil-fsmonitor\n`, "utf8");
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/fsmonitor|config|forbidden/i);
    expect(listAllFilesRecursive(path.join(integrationRepo, "objects"))).toEqual(objectsBefore);

    // 4. Inject [include] directive -> MUST fail closed with 0 writes!
    fs.writeFileSync(configPath, `${origConfig}\n[include]\n\tpath = /tmp/evil.gitconfig\n`, "utf8");
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/include|config|forbidden/i);
    expect(listAllFilesRecursive(path.join(integrationRepo, "objects"))).toEqual(objectsBefore);

    // 5. Flip core.bare = false -> MUST fail closed with 0 writes!
    fs.writeFileSync(configPath, origConfig.replace(/bare\s*=\s*true/i, "bare = false"), "utf8");
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/bare|config/i);
    expect(listAllFilesRecursive(path.join(integrationRepo, "objects"))).toEqual(objectsBefore);

    // 6. Restore config and plant objects/info/alternates -> MUST fail closed with 0 writes!
    fs.writeFileSync(configPath, origConfig, "utf8");
    const infoDir = path.join(integrationRepo, "objects", "info");
    fs.mkdirSync(infoDir, { recursive: true });
    fs.writeFileSync(path.join(infoDir, "alternates"), "/tmp/other-objects\n", "utf8");
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(/alternates|bare|layout/i);

    // 7. Remove alternates -> clean pinned bare repo commits normally!
    fs.unlinkSync(path.join(infoDir, "alternates"));
    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries);
    expect(committed.resultCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.resultCommit).not.toBe(baseCommit);
  });
});
