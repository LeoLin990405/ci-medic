// R24-05 (A1 #2,#3 + A2 #4,#5 / D-10): host publication must stay on the directory that was
// verified, pack/idx bytes must be verified once and published from that buffer, an orphan idx
// must be rejected, and rev-list path tokens must not become object ids.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as safeFs from "../../../src/execution/adapters/fs/safe-fs.js";
import { createGitVcs, setGitPublishInterruptForTests } from "../../../src/execution/adapters/vcs/git-vcs.js";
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

function createSourceRepo(prefix: string): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir(prefix);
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

function packAllStageObjects(stageDir: string): void {
  const objectsDir = path.join(stageDir, "objects");
  const allNames = runGit(["cat-file", "--batch-all-objects", "--batch-check=%(objectname)"], stageDir);
  execFileSync(
    "git",
    ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "pack-objects", "--quiet", path.join(objectsDir, "pack", "pack")],
    {
      cwd: stageDir,
      input: `${allNames}\n`,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  );
  for (const shard of fs.readdirSync(objectsDir)) {
    if (/^[0-9a-f]{2}$/.test(shard)) fs.rmSync(path.join(objectsDir, shard), { recursive: true, force: true });
  }
}

function regularFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const name of fs.readdirSync(cur)) {
      const abs = path.join(cur, name);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (st.isFile()) out.push(abs);
    }
  };
  walk(dir);
  return out;
}

afterEach(() => {
  gitSpy.afterVerb = null;
  gitSpy.afterHook = null;
  setGitPublishInterruptForTests(null);
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R24-05 fd-bound single-read pack publication", () => {
  it("writes zero bytes into a directory swapped in front of the verified objects path", async () => {
    const root = makeTempDir("cimedic-r24-05-swap-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo("cimedic-r24-05-swap-src-");
    const integrationRepo = path.join(dataDir, "repos", "g_swap.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const objectsPath = path.join(integrationRepo, "objects");
    const outside = path.join(root, "outside-target");
    const realRead = safeFs.readBoundedRegularFileWithin;
    let swapped = false;
    vi.spyOn(safeFs, "readBoundedRegularFileWithin").mockImplementation((trustedRoot, filePath, maxBytes) => {
      if (!swapped && filePath.includes(`${path.sep}objects${path.sep}`) && filePath.includes(".host-git-stage")) {
        swapped = true;
        fs.renameSync(objectsPath, outside);
        fs.mkdirSync(path.join(objectsPath, "pack"), { recursive: true, mode: 0o700 });
      }
      return realRead(trustedRoot, filePath, maxBytes);
    });
    const realWrite = safeFs.writeExclusivePinnedFileWithin;
    let pathWrites = 0;
    vi.spyOn(safeFs, "writeExclusivePinnedFileWithin").mockImplementation((trustedRoot, filePath, bytes, mode) => {
      pathWrites += 1;
      return realWrite(trustedRoot, filePath, bytes, mode);
    });
    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 24;\n")]),
    ).rejects.toThrow(/IDENTITY_MISMATCH/);
    expect(swapped).toBe(true);
    expect(pathWrites).toBe(0);
    expect(regularFiles(objectsPath)).toEqual([]);
  }, 60_000);

  it("publishes the first verified pack buffer when a second read would see different bytes", async () => {
    const root = makeTempDir("cimedic-r24-05-reread-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo("cimedic-r24-05-reread-src-");
    const integrationRepo = path.join(dataDir, "repos", "g_reread.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => packAllStageObjects(findStageDir(dataDir));
    const firstPacks = new Map<string, Buffer>();
    const realRead = safeFs.readBoundedRegularFileWithin;
    vi.spyOn(safeFs, "readBoundedRegularFileWithin").mockImplementation((trustedRoot, filePath, maxBytes) => {
      const res = realRead(trustedRoot, filePath, maxBytes);
      if (!filePath.endsWith(".pack") || !res.ok) return res;
      const key = path.basename(filePath);
      const seen = firstPacks.get(key);
      if (!seen) {
        firstPacks.set(key, Buffer.from(res.bytes));
        return res;
      }
      const mutated = Buffer.from(res.bytes);
      mutated[8] = mutated[8]! ^ 0xff;
      const sum = createHash("sha1").update(mutated.subarray(0, mutated.length - 20)).digest();
      sum.copy(mutated, mutated.length - 20);
      return { ok: true, bytes: new Uint8Array(mutated) };
    });
    let thrown: unknown = null;
    try {
      await vcs.commitSnapshot(integrationRepo, baseCommit, [
        makeBlobEntry("src/index.ts", "export const v = 25;\n"),
      ]);
    } catch (err) {
      thrown = err;
    }
    expect(firstPacks.size).toBeGreaterThan(0);
    const destName = fs.readdirSync(path.join(integrationRepo, "objects", "pack")).find((n) => n.endsWith(".pack"));
    expect(destName).toBeTruthy();
    const published = fs.readFileSync(path.join(integrationRepo, "objects", "pack", destName!));
    const first = firstPacks.get(destName!);
    expect(first).toBeTruthy();
    expect(Buffer.compare(published, first!)).toBe(0);
    expect(thrown).toBeNull();
  }, 60_000);

  it("rejects an orphan pack index that has no matching pack", async () => {
    const root = makeTempDir("cimedic-r24-05-orphan-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo("cimedic-r24-05-orphan-src-");
    const integrationRepo = path.join(dataDir, "repos", "g_orphan.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const orphanName = `pack-${"ab".repeat(20)}.idx`;
    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      packAllStageObjects(stageDir);
      const packDir = path.join(stageDir, "objects", "pack");
      const idx = fs.readdirSync(packDir).find((n) => n.endsWith(".idx"));
      expect(idx).toBeTruthy();
      fs.copyFileSync(path.join(packDir, idx!), path.join(packDir, orphanName));
    };
    const destPack = path.join(integrationRepo, "objects", "pack");
    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 26;\n")]),
    ).rejects.toThrow(/orphan|idx|TAMPERED|UNAUTHORIZED/i);
    const names = fs.existsSync(destPack) ? fs.readdirSync(destPack) : [];
    expect(names).not.toContain(orphanName);
  }, 60_000);

  it("does not authorize a rev-list path token as an object id", async () => {
    const root = makeTempDir("cimedic-r24-05-path-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const sourceDir = makeTempDir("cimedic-r24-05-path-src-");
    runGit(["init", "--quiet"], sourceDir);
    const planted = Buffer.from("PLANTED_R24_05", "utf8");
    const inflated = Buffer.concat([Buffer.from(`blob ${planted.byteLength}\0`, "utf8"), planted]);
    const plantedHash = createHash("sha1").update(inflated).digest("hex");
    fs.writeFileSync(path.join(sourceDir, plantedHash), "real-file\n", "utf8");
    runGit(["add", "."], sourceDir);
    runGit(["commit", "--quiet", "-m", "init"], sourceDir);
    const baseCommit = runGit(["rev-parse", "HEAD"], sourceDir);
    const integrationRepo = path.join(dataDir, "repos", "g_path.git");
    const vcs = createGitVcs({ dataDir });
    gitSpy.afterVerb = "fetch";
    let hookFired = false;
    gitSpy.afterHook = () => {
      hookFired = true;
      const stageDir = findStageDir(dataDir);
      const shard = plantedHash.slice(0, 2);
      const shardDir = path.join(stageDir, "objects", shard);
      fs.mkdirSync(shardDir, { recursive: true });
      fs.writeFileSync(path.join(shardDir, plantedHash.slice(2)), zlib.deflateSync(inflated));
    };
    await expect(vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit)).rejects.toThrow();
    expect(hookFired).toBe(true);
    const probe = spawnSync("git", ["--git-dir", integrationRepo, "cat-file", "-t", plantedHash], { encoding: "utf8" });
    expect(probe.status).not.toBe(0);
  }, 60_000);

  it("rejects a short pinned write and publishes the full object on retry", async () => {
    const root = makeTempDir("cimedic-r24-05-short-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo("cimedic-r24-05-short-src-");
    const integrationRepo = path.join(dataDir, "repos", "g_short.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const entry = makeBlobEntry("src/index.ts", "export const v = 27;\n");
    let armed = true;
    setGitPublishInterruptForTests((rel) => {
      if (!armed || rel.includes("/") === false) return null;
      armed = false;
      return "short";
    });
    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [entry]),
    ).rejects.toThrow(/short write|TAMPERED/);
    setGitPublishInterruptForTests(null);
    await vcs.commitSnapshot(integrationRepo, baseCommit, [entry]);
    const probe = spawnSync("git", ["--git-dir", integrationRepo, "cat-file", "-t", entry.hash], { encoding: "utf8" });
    expect(probe.status).toBe(0);
    expect(probe.stdout.trim()).toBe("blob");
  }, 60_000);

  it("rolls back a pack when the paired idx publish fails, then retries both", async () => {
    const root = makeTempDir("cimedic-r24-05-pair-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo("cimedic-r24-05-pair-src-");
    const integrationRepo = path.join(dataDir, "repos", "g_pair.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const entry = makeBlobEntry("src/index.ts", "export const v = 28;\n");
    const armPack = (): void => {
      gitSpy.afterVerb = "commit-tree";
      gitSpy.afterHook = () => packAllStageObjects(findStageDir(dataDir));
    };
    armPack();
    setGitPublishInterruptForTests((rel) => (rel.endsWith(".pack") ? "fail-idx" : null));
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, [entry])).rejects.toThrow(/idx publish failed|TAMPERED/);
    const destPack = path.join(integrationRepo, "objects", "pack");
    const leftovers = fs.existsSync(destPack) ? fs.readdirSync(destPack) : [];
    const packLeft = leftovers.filter((n) => n.endsWith(".pack"));
    const idxLeft = leftovers.filter((n) => n.endsWith(".idx"));
    expect(packLeft).toHaveLength(1);
    expect(idxLeft).toEqual([]);
    const survivingPack = fs.readFileSync(path.join(destPack, packLeft[0]!));
    setGitPublishInterruptForTests(null);
    armPack();
    await vcs.commitSnapshot(integrationRepo, baseCommit, [entry]);
    const published = fs.readdirSync(destPack);
    expect(published.some((n) => n.endsWith(".pack"))).toBe(true);
    expect(published.some((n) => n.endsWith(".idx"))).toBe(true);
    expect(fs.readFileSync(path.join(destPack, packLeft[0]!)).equals(survivingPack)).toBe(true);
  }, 60_000);

  it("does not publish refs into a directory swapped in front of the pinned refs fd", async () => {
    const root = makeTempDir("cimedic-r24-05-refs-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo("cimedic-r24-05-refs-src-");
    const integrationRepo = path.join(dataDir, "repos", "g_refs.git");
    const vcs = createGitVcs({ dataDir });
    let hookFired = false;
    gitSpy.afterVerb = "--format=%(refname)%00%(objectname)";
    gitSpy.afterHook = () => {
      hookFired = true;
      const refs = path.join(integrationRepo, "refs");
      fs.renameSync(refs, path.join(integrationRepo, "refs.real"));
      fs.mkdirSync(refs, { recursive: true });
    };
    await expect(vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit)).rejects.toThrow(/IDENTITY_MISMATCH/);
    expect(hookFired).toBe(true);
    expect(fs.readdirSync(path.join(integrationRepo, "refs"))).toEqual([]);
  }, 60_000);
});
