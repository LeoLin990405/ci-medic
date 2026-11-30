// R20-01 (Auditor 1 #1 + Auditor 2 #1 / C6-INT-01, C6-INT-02, C6-TR-06, D-4, D-10):
// Staged Git objects MUST be verified by recomputing the content hash (SHA-1/SHA-256) on the EXACT
// bytes that are published, read through pinned dirfd/file descriptors (zero post-check path re-open),
// and pack/idx checksums MUST be validated on those same bytes. A same-UID content drift, a symlinked
// staging object store, or a mid-publish write fault MUST leave ZERO unverified bytes in the host
// integration object store and fail closed.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  }).trim();
}

function createSourceRepo(): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir("cimedic-r20-01-src-");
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

function listAllFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (cur: string, rel: string): void => {
    for (const name of fs.readdirSync(cur).sort()) {
      const full = path.join(cur, name);
      const nextRel = rel ? `${rel}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full, nextRel);
      else out.push(nextRel);
    }
  };
  walk(dir, "");
  return out;
}

function findStageDir(dataDir: string): string {
  const stageRoot = path.join(dataDir, ".host-git-stage");
  const slots = fs.readdirSync(stageRoot).filter((n) => n.startsWith("stg-"));
  expect(slots.length).toBe(1);
  return path.join(stageRoot, slots[0]!);
}

function firstStagedLooseObject(stageDir: string): { readonly path: string; readonly name: string } {
  const objectsDir = path.join(stageDir, "objects");
  for (const shard of fs.readdirSync(objectsDir).sort()) {
    if (!/^[0-9a-f]{2}$/.test(shard)) continue;
    const shardDir = path.join(objectsDir, shard);
    if (!fs.lstatSync(shardDir).isDirectory()) continue;
    for (const file of fs.readdirSync(shardDir).sort()) {
      if (!/^[0-9a-f]{38}$/.test(file) && !/^[0-9a-f]{62}$/.test(file)) continue;
      return { path: path.join(shardDir, file), name: `${shard}${file}` };
    }
  }
  throw new Error("no staged loose object found");
}

const EVIL_MARKER = "R20_01_UNVERIFIED_EVIL_BYTES";

function evilLooseObjectBytes(): Buffer {
  const content = Buffer.from(`${EVIL_MARKER}\n`, "utf8");
  const header = Buffer.from(`blob ${content.byteLength}\0`, "utf8");
  return zlib.deflateSync(Buffer.concat([header, content]));
}

/** Recompute every destination loose object's content hash; return names whose bytes do NOT match. */
function mismatchedDestinationObjects(objectsDir: string): string[] {
  const bad: string[] = [];
  if (!fs.existsSync(objectsDir)) return bad;
  for (const shard of fs.readdirSync(objectsDir).sort()) {
    if (!/^[0-9a-f]{2}$/.test(shard)) continue;
    const shardDir = path.join(objectsDir, shard);
    if (!fs.lstatSync(shardDir).isDirectory()) continue;
    for (const file of fs.readdirSync(shardDir).sort()) {
      if (!/^[0-9a-f]{38}$/.test(file) && !/^[0-9a-f]{62}$/.test(file)) continue;
      const name = `${shard}${file}`;
      const raw = fs.readFileSync(path.join(shardDir, file));
      let inflated: Buffer;
      try {
        inflated = zlib.inflateSync(raw);
      } catch {
        bad.push(name);
        continue;
      }
      const algo = name.length === 64 ? "sha256" : "sha1";
      const recomputed = createHash(algo).update(inflated).digest("hex");
      if (recomputed !== name) bad.push(name);
    }
  }
  return bad;
}

function destinationContainsEvil(objectsDir: string): boolean {
  if (!fs.existsSync(objectsDir)) return false;
  for (const rel of listAllFilesRecursive(objectsDir)) {
    const full = path.join(objectsDir, rel);
    if (!fs.lstatSync(full).isFile()) continue;
    try {
      const inflated = zlib.inflateSync(fs.readFileSync(full));
      if (inflated.includes(EVIL_MARKER)) return true;
    } catch {
      // not a loose object (pack/idx) — ignore
    }
  }
  return false;
}

afterEach(() => {
  gitSpy.afterVerb = null;
  gitSpy.afterHook = null;
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R20-01: dirfd-anchored staging publication with streaming content-hash verification", () => {
  it("rejects staged loose-object content drift and publishes ZERO unverified bytes (A1 #1, A2 #1)", async () => {
    const root = makeTempDir("cimedic-r20-01-drift-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_drift.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const objectsDir = path.join(integrationRepo, "objects");
    const before = listAllFilesRecursive(objectsDir);

    // After the staging repository is fully constructed (commit-tree) but BEFORE publication,
    // overwrite a staged loose object with validly-compressed DIFFERENT content (same-UID drift).
    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      const target = firstStagedLooseObject(stageDir);
      fs.chmodSync(target.path, 0o644);
      fs.writeFileSync(target.path, evilLooseObjectBytes());
    };

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 31337;\n")]),
    ).rejects.toThrow(/TAMPERED|verification|hash|symlink|escape|mismatch|UNAUTHORIZED/i);

    // ZERO unverified bytes may reach the host object store: every present loose object must recompute
    // to its name, the evil marker must be absent, and no new object may appear from the failed commit.
    expect(mismatchedDestinationObjects(objectsDir)).toEqual([]);
    expect(destinationContainsEvil(objectsDir)).toBe(false);
    expect(listAllFilesRecursive(objectsDir)).toEqual(before);
  }, 30_000);

  it("rejects a symlinked staging object store swapped in before publication and writes ZERO external bytes (A2 #1)", async () => {
    const root = makeTempDir("cimedic-r20-01-symlink-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_sym.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const objectsDir = path.join(integrationRepo, "objects");
    const before = listAllFilesRecursive(objectsDir);

    // External object store holding an evil loose object named exactly like a legitimate staged object.
    const externalObjects = path.join(root, "external-objects");
    const evilName = createHash("sha1").update(zlib.inflateSync(evilLooseObjectBytes())).digest("hex");
    fs.mkdirSync(path.join(externalObjects, evilName.slice(0, 2)), { recursive: true });
    fs.writeFileSync(path.join(externalObjects, evilName.slice(0, 2), evilName.slice(2)), evilLooseObjectBytes());
    const externalBefore = listAllFilesRecursive(externalObjects);

    gitSpy.afterVerb = "commit-tree";
    gitSpy.afterHook = () => {
      const stageDir = findStageDir(dataDir);
      const stageObjects = path.join(stageDir, "objects");
      const backup = path.join(root, "stage-objects-backup");
      fs.renameSync(stageObjects, backup);
      fs.symlinkSync(externalObjects, stageObjects);
    };

    await expect(
      vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 4242;\n")]),
    ).rejects.toThrow(/TAMPERED|verification|hash|symlink|escape|mismatch|pin|UNAUTHORIZED|IDENTITY/i);

    expect(mismatchedDestinationObjects(objectsDir)).toEqual([]);
    expect(destinationContainsEvil(objectsDir)).toBe(false);
    expect(listAllFilesRecursive(objectsDir)).toEqual(before);
    expect(listAllFilesRecursive(externalObjects)).toEqual(externalBefore);
  }, 30_000);

  it("a mid-publish write fault leaves ZERO partial/unverified objects in the destination (A1 #1)", async () => {
    const root = makeTempDir("cimedic-r20-01-fault-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_fault.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const objectsDir = path.join(integrationRepo, "objects");

    setGitPublishInterruptForTests(() => "short");
    try {
      await expect(
        vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlobEntry("src/index.ts", "export const v = 777;\n")]),
      ).rejects.toThrow(/short write|TAMPERED|pinned publish/i);
    } finally {
      setGitPublishInterruptForTests(null);
    }
    const publishSrc = fs.readFileSync(
      path.join(path.dirname(new URL(import.meta.url).pathname), "../../../src/execution/adapters/vcs/git-vcs.ts"),
      "utf8",
    );
    expect(publishSrc).not.toContain('fs.openSync("/dev/null"');
    // Every object that DID land must be fully verified; no partial/corrupt loose object may remain.
    expect(mismatchedDestinationObjects(objectsDir)).toEqual([]);
    expect(destinationContainsEvil(objectsDir)).toBe(false);
  }, 30_000);
});
