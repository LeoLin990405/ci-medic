// R21-02 (A1 #2 + A2 #2 / C6-TR-06, C6-INT-01/02, D-4):
// Confined Git staging (identity re-verify around subprocess writes), authorized-object-only publication
// with pack/idx binding, and bounded decompressed inflation.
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
        if (gitArgs.some((a) => a === gitSpy.afterVerb)) {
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
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();
}

function createSourceRepo(): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir("cimedic-r21-02-src-");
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
  return {
    path: relPath,
    mode: "100644",
    hash,
    sizeBytes: bytes.byteLength,
    isSymlink: false,
    contentBytes: new Uint8Array(bytes),
  };
}

function findStageDir(dataDir: string): string {
  const stageRoot = path.join(dataDir, ".host-git-stage");
  const slots = fs.readdirSync(stageRoot).filter((n) => n.startsWith("stg-"));
  expect(slots.length).toBe(1);
  return path.join(stageRoot, slots[0]!);
}

function makeUnauthorizedLooseObject(objectsDir: string, content: string): string {
  const bytes = Buffer.from(content, "utf8");
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  const inflated = Buffer.concat([header, bytes]);
  const hash = createHash("sha1").update(inflated).digest("hex");
  const shard = hash.slice(0, 2);
  const file = hash.slice(2);
  fs.mkdirSync(path.join(objectsDir, shard), { recursive: true });
  fs.writeFileSync(path.join(objectsDir, shard, file), zlib.deflateSync(inflated));
  return hash;
}

afterEach(() => {
  gitSpy.afterVerb = null;
  gitSpy.afterHook = null;
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R21-02: confined staging publication and bounded inflation", () => {
  it("rejects a staging-directory swap before hash-object and publishes zero destination objects (A1 #2)", async () => {
    const root = makeTempDir("cimedic-r21-02-swap-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_swap.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const beforeCount = fs.existsSync(path.join(integrationRepo, "objects"))
      ? fs.readdirSync(path.join(integrationRepo, "objects"), { recursive: true }).length
      : 0;

    gitSpy.afterVerb = "hash-object";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      const anchor = path.join(dataDir, ".host-git-stage");
      const swapped = path.join(root, "evil-stage");
      fs.renameSync(stageDir, swapped);
      fs.mkdirSync(stageDir, { recursive: true });
      runGit(["init", "--bare", "--quiet"], stageDir);
    };

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 99;\n")]),
    ).rejects.toThrow(/IDENTITY_MISMATCH|swap|TAMPERED|pin/i);

    const afterCount = fs.existsSync(path.join(integrationRepo, "objects"))
      ? fs.readdirSync(path.join(integrationRepo, "objects"), { recursive: true }).length
      : 0;
    expect(afterCount).toBe(beforeCount);
  }, 30_000);

  it("rejects hash-valid but unauthorized staged loose objects (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r21-02-unauth-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_unauth.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const destObjects = path.join(integrationRepo, "objects");
    const before = fs.existsSync(destObjects) ? fs.readdirSync(destObjects, { recursive: true }).length : 0;

    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      const objectsDir = path.join(stageDir, "objects");
      makeUnauthorizedLooseObject(objectsDir, "UNAUTHORIZED_R21_02_LOOSE_OBJECT");
    };

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 2;\n")]),
    ).rejects.toThrow(/unauthorized|UNAUTHORIZED|TAMPERED/i);

    const after = fs.existsSync(destObjects) ? fs.readdirSync(destObjects, { recursive: true }).length : 0;
    expect(after).toBe(before);
  }, 30_000);

  it("enforces the 64 MiB decompression cap DURING inflation of an authorized object (R30-03)", async () => {
    const root = makeTempDir("cimedic-r21-02-inflate-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_inflate.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);

    // A REAL >64 MiB blob submitted through the public snapshot entry: its hash is correct and it is
    // part of the committed tree, so it passes the authorized-closure check and reaches decompression.
    const hugeContent = "a".repeat(65 * 1024 * 1024);
    const hugeEntry = makeBlobEntry("src/huge.ts", hugeContent);

    const realInflate = zlib.inflateSync.bind(zlib);
    const inflateCaps: Array<number | undefined> = [];
    vi.spyOn(zlib, "inflateSync").mockImplementation(((buf: ArrayBufferView, opts?: { maxOutputLength?: number }) => {
      inflateCaps.push(opts?.maxOutputLength);
      return realInflate(buf, opts);
    }) as typeof zlib.inflateSync);

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [hugeEntry]),
    ).rejects.toThrow(/decompressed size exceeds cap/i);

    expect(inflateCaps.length, "the authorized object must reach decompression").toBeGreaterThanOrEqual(1);
    for (const cap of inflateCaps) {
      expect(typeof cap, "inflate must be bounded by maxOutputLength DURING decompression").toBe("number");
      expect(cap, "maxOutputLength must not exceed the 64 MiB cap").toBeLessThanOrEqual(64 * 1024 * 1024);
    }
  }, 90_000);

  it("mid-object partial write after header bytes fails closed with zero new destination objects (A1 Imp #1)", async () => {
    const root = makeTempDir("cimedic-r21-02-partial-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_partial.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const destObjects = path.join(integrationRepo, "objects");
    const before = fs.existsSync(destObjects) ? fs.readdirSync(destObjects, { recursive: true }).length : 0;

    gitSpy.afterVerb = "hash-object";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      const objectsDir = path.join(stageDir, "objects");
      outer: for (const shard of fs.readdirSync(objectsDir)) {
        if (!/^[0-9a-f]{2}$/.test(shard)) continue;
        const shardDir = path.join(objectsDir, shard);
        for (const file of fs.readdirSync(shardDir)) {
          const full = path.join(shardDir, file);
          const buf = fs.readFileSync(full);
          fs.writeFileSync(full, buf.subarray(0, Math.min(buf.byteLength, 12)));
          break outer;
        }
      }
    };

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 4;\n")]),
    ).rejects.toThrow();

    const after = fs.existsSync(destObjects) ? fs.readdirSync(destObjects, { recursive: true }).length : 0;
    expect(after).toBe(before);
  }, 30_000);
});