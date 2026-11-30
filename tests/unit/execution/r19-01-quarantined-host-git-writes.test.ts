// R19-01 (Auditor 1 #1 + Auditor 2 #1 / C6-INT-01, C6-INT-02, C6-TR-06, D-2, D-4):
// Every host Git subprocess MUST run isolated from system/global/attribute config, with an empty HOME,
// no hooks, no external diff / textconv driver, and no network protocol; and Git object/ref construction
// MUST NEVER be written through a path that a same-UID process can swap between verification and the first
// write. Object construction therefore happens inside a private 0700 staging repository and is published
// into `<repo>.git` through pinned descriptor writes after re-verifying every pinned descriptor, so a
// controlled swap between the pre-check and the first Git write leaves ZERO objects/refs in the external
// target and fails closed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { SnapshotEntry } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

const gitSpy = vi.hoisted(() => ({
  calls: [] as Array<{ readonly args: readonly string[]; readonly env: Record<string, string> }>,
  armed: false,
  onFirstRepoCommand: null as null | (() => void),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const realSpawnSync = actual.spawnSync as unknown as (
    command: string,
    args: readonly string[],
    options?: unknown,
  ) => unknown;
  return {
    ...actual,
    spawnSync: (command: string, args: readonly string[], options?: { env?: Record<string, string> }) => {
      const gitAt = Array.isArray(args) ? args.indexOf("git") : -1;
      const argv = command === "git" ? [...args] : gitAt >= 0 ? args.slice(gitAt + 1) : null;
      if (argv) {
        gitSpy.calls.push({ args: argv, env: { ...((options && options.env) ?? {}) } });
        if (gitSpy.armed && isGitObjectWriteCommand(argv)) {
          gitSpy.armed = false;
          const hook = gitSpy.onFirstRepoCommand;
          gitSpy.onFirstRepoCommand = null;
          if (hook) hook();
        }
      }
      return realSpawnSync(command, args, options);
    },
  };
});

// Populated by each test before arming the controlled swap.
let watchedRepoPath = "";

const GIT_OBJECT_WRITE_VERBS = new Set(["hash-object", "mktree", "commit-tree", "fetch", "update-ref", "init"]);

/**
 * True for the FIRST Git subprocess that can construct or publish objects/refs. This is the exact
 * window the auditor flagged: a same-UID swap performed here must not reach any external object store.
 */
function isGitObjectWriteCommand(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (typeof arg !== "string") continue;
    if (GIT_OBJECT_WRITE_VERBS.has(arg)) return true;
  }
  return false;
}

function targetsVerifiedRepo(argv: readonly string[]): boolean {
  if (watchedRepoPath.length === 0) return false;
  return argv.some((a) => typeof a === "string" && a === `--git-dir=${watchedRepoPath}`);
}

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function runGit(args: readonly string[], cwd?: string): string {
  const res = execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  });
  return res.trim();
}

function createSourceRepo(): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir("cimedic-r19-01-src-");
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

function configPairValue(argv: readonly string[], key: string): string | null {
  for (let i = 0; i < argv.length - 1; i += 1) {
    if (argv[i] === "-c" && typeof argv[i + 1] === "string" && argv[i + 1]!.startsWith(`${key}=`)) {
      return argv[i + 1]!.slice(key.length + 1);
    }
  }
  return null;
}

function isDiffCommand(argv: readonly string[]): boolean {
  const idx = argv.indexOf("diff");
  return idx >= 0 && !argv[idx - 1]?.startsWith("-c");
}

afterEach(() => {
  gitSpy.armed = false;
  gitSpy.onFirstRepoCommand = null;
  gitSpy.calls.length = 0;
  watchedRepoPath = "";
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R19-01: quarantined host Git object writes & isolated subprocess config", () => {
  it("writes ZERO objects/refs into a swapped external bare repo when the verified repo is replaced mid-flight (A1 #1, A2 #1)", async () => {
    const root = makeTempDir("cimedic-r19-01-midflight-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_mid.git");
    watchedRepoPath = integrationRepo;

    // External victim bare repo OUTSIDE <dataDir>/repos, pre-seeded with baseCommit so a
    // path-reopening implementation would happily commit into it.
    const externalBare = path.join(root, "external-victim.git");
    runGit(["init", "--bare", "--quiet", externalBare]);
    runGit([`--git-dir=${externalBare}`, "fetch", "--quiet", sourceDir, "HEAD:refs/heads/main"]);
    const externalObjectsBefore = listAllFilesRecursive(path.join(externalBare, "objects"));
    const externalRefsBefore = listAllFilesRecursive(path.join(externalBare, "refs"));

    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const legitObjectsBefore = listAllFilesRecursive(path.join(integrationRepo, "objects"));
    const legitRefsBefore = listAllFilesRecursive(path.join(integrationRepo, "refs"));

    const backupRepo = path.join(root, "legit-backup.git");
    const modifiedEntries = [makeBlobEntry("src/index.ts", "export const v = 31337;\n")];

    // Controlled swap: replace the verified repository with a symlink to the external bare repo
    // AFTER verification but BEFORE the first Git object write.
    gitSpy.armed = true;
    gitSpy.onFirstRepoCommand = () => {
      fs.renameSync(integrationRepo, backupRepo);
      fs.symlinkSync(externalBare, integrationRepo);
    };

    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries)).rejects.toThrow(
      /symlink|identity|swap|mismatch|pin|escape|bare/i,
    );

    // ZERO objects and ZERO refs may ever land in the externally swapped target!
    expect(listAllFilesRecursive(path.join(externalBare, "objects"))).toEqual(externalObjectsBefore);
    expect(listAllFilesRecursive(path.join(externalBare, "refs"))).toEqual(externalRefsBefore);

    // Restore the verified repository: it must be byte-identical and usable again (fail closed, not corrupted).
    try { fs.unlinkSync(integrationRepo); } catch { /* ignore */ }
    fs.renameSync(backupRepo, integrationRepo);
    expect(listAllFilesRecursive(path.join(integrationRepo, "objects"))).toEqual(legitObjectsBefore);
    expect(listAllFilesRecursive(path.join(integrationRepo, "refs"))).toEqual(legitRefsBefore);
    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, modifiedEntries);
    expect(committed.resultCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(committed.resultCommit).not.toBe(baseCommit);
  }, 30_000);

  it("runs every git subprocess with isolated config env and hardened global flags, and disables external diff/textconv on every diff (A1 #1, A2 #1)", async () => {
    const root = makeTempDir("cimedic-r19-01-isolation-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_iso.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, [
      makeBlobEntry("src/index.ts", "export const v = 2;\n"),
    ]);
    await vcs.diffText(integrationRepo, baseCommit, committed.resultCommit);
    await vcs.diffNames(integrationRepo, baseCommit, committed.resultCommit);

    const calls = gitSpy.calls.slice();
    expect(calls.length).toBeGreaterThan(3);
    let sawDiff = false;
    for (const call of calls) {
      expect(call.env["GIT_CONFIG_NOSYSTEM"]).toBe("1");
      expect(call.env["GIT_CONFIG_GLOBAL"]).toBe("/dev/null");
      expect(call.env["GIT_ATTR_NOSYSTEM"]).toBe("1");
      expect(call.env["HOME"]).toBe("");
      expect(configPairValue(call.args, "core.hooksPath")).toBe("/dev/null");
      expect(configPairValue(call.args, "diff.external")).toBe("");
      expect(configPairValue(call.args, "diff.mnemonicPrefix")).toBe("false");
      expect(configPairValue(call.args, "protocol.allow")).toBe("never");
      if (isDiffCommand(call.args)) {
        sawDiff = true;
        expect(call.args).toContain("--no-ext-diff");
        expect(call.args).toContain("--no-textconv");
      }
    }
    expect(sawDiff).toBe(true);
  }, 30_000);

  it("ignores a repo-local [diff] external driver when producing diffs (A2 #1)", async () => {
    const root = makeTempDir("cimedic-r19-01-extdiff-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_ext.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);

    // Plant a repo-local external diff driver (survives R18-04 config validation) that leaves a marker.
    const markerPath = path.join(root, "external-diff-marker.txt");
    const driverPath = path.join(root, "external-diff-driver.sh");
    fs.writeFileSync(
      driverPath,
      `#!/bin/sh\necho "EXTERNAL_DIFF_INVOKED" >> ${JSON.stringify(markerPath)}\nexec diff "$2" "$5"\n`,
      "utf8",
    );
    fs.chmodSync(driverPath, 0o755);
    const configPath = path.join(integrationRepo, "config");
    fs.writeFileSync(configPath, `${fs.readFileSync(configPath, "utf8")}\n[diff]\n\texternal = ${driverPath}\n`, "utf8");

    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, [
      makeBlobEntry("src/index.ts", "export const v = 4242;\n"),
    ]);
    const diff = await vcs.diffText(integrationRepo, baseCommit, committed.resultCommit);
    const names = await vcs.diffNames(integrationRepo, baseCommit, committed.resultCommit);

    expect(fs.existsSync(markerPath)).toBe(false);
    expect(diff).toContain("--- a/src/index.ts");
    expect(diff).toContain("+++ b/src/index.ts");
    expect(names).toEqual(["src/index.ts"]);
  }, 30_000);
});
