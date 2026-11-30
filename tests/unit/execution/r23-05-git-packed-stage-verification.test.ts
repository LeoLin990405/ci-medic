// R23-05 (A2 #5 + A2 Imp #2 / C6-INT-01, C6-INT-02, C6-TR-06, D-4, D-10):
// Pack authorization MUST verify the real pack INDEX (the object IDs the .idx lists) against the
// authorized closure and bind the .pack to its .idx via the recorded pack trailer checksum — NOT compare
// the pack FILENAME hash (a pack checksum, a different layer) against reachable object IDs. A real packed
// staging repository (git gc fixture) must publish its packed objects successfully with index trailer pairing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { SnapshotEntry } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

const gitSpy = vi.hoisted(() => ({
  afterVerb: null as string | null,
  afterHook: null as null | (() => void),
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
    spawnSync: (command: string, args: readonly string[], options?: unknown) => {
      const res = realSpawnSync(command, args, options);
      const gitArgs = command === "git" ? args : Array.isArray(args) && args.includes("git") ? args.slice(args.indexOf("git") + 1) : null;
      if (gitArgs && gitSpy.afterVerb && gitSpy.afterHook) {
        if (args.some((a) => a === gitSpy.afterVerb)) {
          const hook = gitSpy.afterHook;
          gitSpy.afterHook = null;
          gitSpy.afterVerb = null;
          hook();
        }
      }
      return res;
    },
  };
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function runGit(args: readonly string[], cwd?: string): string {
  return execFileSync("git", ["-c", "maintenance.auto=false", "-c", "gc.auto=0", ...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

function createSourceRepo(): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir("cimedic-r23-05-src-");
  runGit(["init", "--quiet"], sourceDir);
  fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
  runGit(["add", "."], sourceDir);
  runGit(["commit", "--quiet", "-m", "init"], sourceDir);
  return { sourceDir, baseCommit: runGit(["rev-parse", "HEAD"], sourceDir) };
}

function makeBlobEntry(relPath: string, content: string): SnapshotEntry {
  const bytes = Buffer.from(content, "utf8");
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  const hash = createHash("sha1").update(header).update(bytes).digest("hex");
  return { path: relPath, mode: "100644", hash, sizeBytes: bytes.byteLength, isSymlink: false, contentBytes: new Uint8Array(bytes) };
}

function findStageDir(dataDir: string): string {
  const stageRoot = path.join(dataDir, ".host-git-stage");
  const slots = fs.readdirSync(stageRoot).filter((n) => n.startsWith("stg-"));
  expect(slots.length).toBe(1);
  return path.join(stageRoot, slots[0]!);
}

// Pack EVERY staged object (commit-tree updates no ref, so --all would pack nothing) by feeding all
// object IDs to pack-objects on stdin, then remove the loose shards so publication must use the pack.
function packAllStageObjects(stageDir: string): void {
  const objectsDir = path.join(stageDir, "objects");
  const allNames = runGit(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], stageDir);
  execFileSync(
    "git",
    ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "pack-objects", "--quiet", path.join(objectsDir, "pack", "pack")],
    { cwd: stageDir, input: `${allNames}\n`, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  for (const shard of fs.readdirSync(objectsDir)) {
    if (/^[0-9a-f]{2}$/.test(shard)) fs.rmSync(path.join(objectsDir, shard), { recursive: true, force: true });
  }
  const packs = fs.readdirSync(path.join(objectsDir, "pack")).filter((f) => f.endsWith(".pack"));
  expect(packs.length).toBeGreaterThan(0);
}

afterEach(() => {
  gitSpy.afterVerb = null;
  gitSpy.afterHook = null;
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R23-05: real packed staging publication with index trailer pairing", () => {
  it("publishes a git-gc-packed staging repository by verifying the pack index object IDs and pack/idx trailer pairing", async () => {
    const root = makeTempDir("cimedic-r23-05-pack-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_pack.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);

    // After commit-tree, pack ALL staged objects into a real pack+idx and remove the loose copies so
    // publication must go through the pack (commit-tree updates no ref, so repack -a would pack nothing).
    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => {
      packAllStageObjects(findStageDir(dataDir));
    };

    const res = await vcs.commitSnapshot(integrationRepo, baseCommit, [
      makeBlobEntry("src/index.ts", "export const v = 5;\n"),
    ]);
    expect(res.resultCommit).toMatch(/^[0-9a-f]{40}$/);

    // The packed objects must be readable from the destination repository (packed object fetch works).
    const cat = runGit(["--git-dir", integrationRepo, "cat-file", "-t", res.resultCommit]);
    expect(cat).toBe("commit");
    const tree = runGit(["--git-dir", integrationRepo, "ls-tree", "-r", res.resultCommit]);
    expect(tree).toContain("src/index.ts");
    // The destination must actually contain a published pack (not only loose objects).
    const destPackDir = path.join(integrationRepo, "objects", "pack");
    const destPacks = fs.existsSync(destPackDir) ? fs.readdirSync(destPackDir).filter((f) => f.endsWith(".pack")) : [];
    expect(destPacks.length).toBeGreaterThan(0);
  }, 60_000);

  it("rejects a staged pack whose index lists an unauthorized object ID (real index verification)", async () => {
    const root = makeTempDir("cimedic-r23-05-packunauth-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_packunauth.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const destObjects = path.join(integrationRepo, "objects");
    const before = fs.existsSync(destObjects) ? fs.readdirSync(destObjects, { recursive: true }).length : 0;

    // Pack the stage, then inject an unauthorized loose object AND repack so the idx lists an unauthorized ID.
    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      const objectsDir = path.join(stageDir, "objects");
      const bytes = Buffer.from("UNAUTHORIZED_R23_05_PACKED_OBJECT", "utf8");
      const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
      const inflated = Buffer.concat([header, bytes]);
      const hash = createHash("sha1").update(inflated).digest("hex");
      fs.mkdirSync(path.join(objectsDir, hash.slice(0, 2)), { recursive: true });
      fs.writeFileSync(path.join(objectsDir, hash.slice(0, 2), hash.slice(2)), zlib.deflateSync(inflated));
      packAllStageObjects(stageDir);
    };

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 6;\n")]),
    ).rejects.toThrow(/unauthorized|UNAUTHORIZED|TAMPERED/i);

    const after = fs.existsSync(destObjects) ? fs.readdirSync(destObjects, { recursive: true }).length : 0;
    expect(after).toBe(before);
  }, 60_000);
});
