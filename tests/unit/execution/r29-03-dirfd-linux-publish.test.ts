// R29-03: alternates and verify-pack cleanup must refuse a swapped directory, and the
// Linux Python-less publisher must keep the full payload, drop temps, and survive a dead lock.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as gitVcsMod from "../../../src/execution/adapters/vcs/git-vcs.js";
import { createGitVcs, setGitPublishInterruptForTests } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { SnapshotEntry } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

type PythonHook = (value: string | null | undefined) => void;

function pythonHook(): PythonHook | undefined {
  return (gitVcsMod as { setGitPublishPythonForTests?: PythonHook }).setGitPublishPythonForTests;
}

afterEach(() => {
  setGitPublishInterruptForTests(null);
  pythonHook()?.(undefined);
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R29",
  GIT_AUTHOR_EMAIL: "r29@local",
  GIT_COMMITTER_NAME: "R29",
  GIT_COMMITTER_EMAIL: "r29@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(res.stderr || `git ${args.join(" ")} failed`);
  return (res.stdout ?? "").trim();
}

function makeBlob(relPath: string, content: string): SnapshotEntry {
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

function requireNodePublisher(): void {
  const hook = pythonHook();
  if (!hook) throw new Error("setGitPublishPythonForTests is not available");
  hook(null);
}

interface SwappedDir {
  readonly path: string;
  readonly secret: string;
  readonly mode: number;
}

function swapInPlace(dir: string): SwappedDir {
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  const hold = path.join(parent, `.hold-${base}-${process.hrtime.bigint().toString()}`);
  const planted = path.join(parent, `.plant-${base}-${process.hrtime.bigint().toString()}`);
  fs.mkdirSync(planted, { recursive: true });
  fs.writeFileSync(path.join(planted, "secret.txt"), "do-not-touch\n", { mode: 0o600 });
  fs.chmodSync(planted, 0o757);
  fs.renameSync(dir, hold);
  fs.renameSync(planted, dir);
  return { path: dir, secret: path.join(dir, "secret.txt"), mode: fs.statSync(dir).mode & 0o777 };
}

function assertUntouched(swapped: SwappedDir): void {
  expect(fs.existsSync(swapped.path), "impostor directory removed").toBe(true);
  expect(fs.readdirSync(swapped.path).sort(), "impostor contents changed").toEqual(["secret.txt"]);
  expect(fs.readFileSync(swapped.secret, "utf8")).toBe("do-not-touch\n");
  expect(fs.statSync(swapped.path).mode & 0o777, "impostor mode bits changed").toBe(swapped.mode);
}

function installFsHooks(opts: { readonly swapInfo?: boolean; readonly swapVerify?: boolean } = {}): {
  armStageSwap: { value: boolean };
  stageDirs: string[];
  verifyDirs: string[];
  infoSwaps: SwappedDir[];
  stageSwaps: SwappedDir[];
  verifySwaps: SwappedDir[];
  restore(): void;
} {
  const origMkdir = fs.mkdirSync;
  const origFstat = fs.fstatSync;
  const origClose = fs.closeSync;
  const origMkdtemp = fs.mkdtempSync;
  const origLstat = fs.lstatSync;
  const origOpen = fs.openSync;
  const stageFds = new Set<number>();
  const stageDirs: string[] = [];
  const verifyDirs: string[] = [];
  const infoSwaps: SwappedDir[] = [];
  const stageSwaps: SwappedDir[] = [];
  const verifySwaps: SwappedDir[] = [];
  const stageFstats = new Map<number, number>();
  const verifyFstats = new Map<string, number>();
  const armStageSwap = { value: false };
  let infoSwapped = false;
  let verifySwapped = false;

  fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.Mode) => {
    const created = origMkdir.call(fs, p, opts as never);
    const abs = path.resolve(String(p));
    if (path.basename(abs).startsWith("stg-")) stageDirs.push(abs);
    return created;
  }) as typeof fs.mkdirSync;

  fs.mkdtempSync = ((prefix: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.BaseEncodingOptions) => {
    const created = origMkdtemp.call(fs, prefix, opts as never);
    if (String(prefix).includes("cimedic-pack-verify-")) verifyDirs.push(created);
    return created;
  }) as typeof fs.mkdtempSync;

  fs.fstatSync = ((fd: number, statOpts?: { bigint?: boolean }) => {
    const st = origFstat.call(fs, fd, statOpts as never);
    if (statOpts?.bigint) return st;
    const stat = st as fs.Stats;
    if (!stat.isDirectory()) return st;
    for (const stageDir of stageDirs) {
      let cur: fs.Stats;
      try { cur = origLstat(stageDir); } catch { continue; }
      if (cur.ino !== stat.ino || cur.dev !== stat.dev) continue;
      const seen = (stageFstats.get(cur.ino) ?? 0) + 1;
      stageFstats.set(cur.ino, seen);
      // The post-init fstat is the last check before objects/info/alternates is written by name.
      if (opts.swapInfo === true && !infoSwapped) {
        const info = path.join(stageDir, "objects", "info");
        if (fs.existsSync(info) && origLstat(info).isDirectory()) {
          infoSwapped = true;
          infoSwaps.push(swapInPlace(info));
        }
      }
      break;
    }
    for (const verifyDir of verifyDirs) {
      let cur: fs.Stats;
      try { cur = origLstat(verifyDir); } catch { continue; }
      if (cur.ino !== stat.ino || cur.dev !== stat.dev) continue;
      const seen = (verifyFstats.get(verifyDir) ?? 0) + 1;
      verifyFstats.set(verifyDir, seen);
      // held fstat is 1; the cleanup fstat is 2, immediately before path removal.
      if (opts.swapVerify === true && seen === 2 && !verifySwapped) {
        verifySwapped = true;
        verifySwaps.push(swapInPlace(verifyDir));
      }
      break;
    }
    return st;
  }) as typeof fs.fstatSync;

  fs.openSync = ((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = origOpen.call(fs, p, flags, mode);
    if (typeof fd === "number") {
      const abs = path.resolve(String(p));
      if (stageDirs.includes(abs)) stageFds.add(fd);
    }
    return fd;
  }) as typeof fs.openSync;

  fs.closeSync = ((fd: number) => {
    const tracked = stageFds.has(fd);
    if (tracked) stageFds.delete(fd);
    // remove() closes the long-lived stage fd after the path identity check and before safeRmWithin.
    // Earlier pin fds close while that stage fd is still open, so they must not swap the directory.
    if (tracked && armStageSwap.value && stageSwaps.length === 0 && stageFds.size === 0) {
      try {
        const st = origFstat.call(fs, fd) as fs.Stats;
        if (st.isDirectory()) {
          for (const stageDir of stageDirs) {
            let cur: fs.Stats;
            try { cur = origLstat(stageDir); } catch { continue; }
            if (cur.ino === st.ino && cur.dev === st.dev && fs.existsSync(path.join(stageDir, "HEAD"))) {
              stageSwaps.push(swapInPlace(stageDir));
              break;
            }
          }
        }
      } catch { /* fd already unusable */ }
    }
    return origClose.call(fs, fd);
  }) as typeof fs.closeSync;

  return {
    armStageSwap,
    stageDirs,
    verifyDirs,
    infoSwaps,
    stageSwaps,
    verifySwaps,
    restore() {
      fs.mkdirSync = origMkdir;
      fs.fstatSync = origFstat;
      fs.closeSync = origClose;
      fs.mkdtempSync = origMkdtemp;
      fs.openSync = origOpen;
    },
  };
}

function sourceRepo(root: string, body: string): { sourceDir: string; baseCommit: string } {
  const sourceDir = path.join(root, "src");
  fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), body);
  runGit(sourceDir, ["init", "--quiet"]);
  runGit(sourceDir, ["add", "-A"]);
  runGit(sourceDir, ["commit", "-m", "base"]);
  return { sourceDir, baseCommit: runGit(sourceDir, ["rev-parse", "HEAD"]) };
}

describe("R29-03 dirfd identity and Linux Python-less publish", () => {
  it("leaves a swapped alternates directory and its mode bits untouched", async () => {
    const root = makeTemp("cimedic-r29-03-alt-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = sourceRepo(root, "export const v = 1;\n");
    const hooks = installFsHooks({ swapInfo: true });
    try {
      const vcs = createGitVcs({ dataDir });
      const integrationRepo = path.join(dataDir, "repos", "g_alt.git");
      try {
        await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
      } catch { /* identity abort is a successful refusal */ }
      expect(hooks.infoSwaps.length, "alternates intermediate directory was not swapped").toBeGreaterThan(0);
      for (const swapped of hooks.infoSwaps) assertUntouched(swapped);
    } finally {
      hooks.restore();
    }
  }, 30_000);

  it("leaves a swapped verify-pack directory and its mode bits untouched", async () => {
    const root = makeTemp("cimedic-r29-03-pack-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = sourceRepo(root, "export const v = 1;\n");
    runGit(sourceDir, ["repack", "-a", "-d"]);
    const packSrc = path.join(sourceDir, ".git", "objects", "pack");
    const hooks = installFsHooks({ swapVerify: true });
    const hookedFstat = fs.fstatSync;
    const copiedStages = new Set<string>();
    fs.fstatSync = ((fd: number, statOpts?: { bigint?: boolean }) => {
      const st = hookedFstat.call(fs, fd, statOpts as never);
      if (!statOpts?.bigint) {
        const stat = st as fs.Stats;
        if (stat.isDirectory()) {
          for (const stageDir of [...hooks.stageDirs]) {
            if (hooks.stageDirs[0] === stageDir || copiedStages.has(stageDir)) continue;
            let cur: fs.Stats;
            try { cur = fs.lstatSync(stageDir); } catch { continue; }
            if (cur.ino !== stat.ino || cur.dev !== stat.dev) continue;
            const dst = path.join(stageDir, "objects", "pack");
            if (fs.existsSync(dst)) {
              copiedStages.add(stageDir);
              for (const name of fs.readdirSync(packSrc)) {
                if (name.endsWith(".pack") || name.endsWith(".idx")) {
                  fs.copyFileSync(path.join(packSrc, name), path.join(dst, name));
                }
              }
            }
          }
        }
      }
      return st;
    }) as typeof fs.fstatSync;
    try {
      const vcs = createGitVcs({ dataDir });
      const integrationRepo = path.join(dataDir, "repos", "g_pack.git");
      await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
      try {
        await vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlob("src/index.ts", "export const v = 2;\n")]);
      } catch { /* verify cleanup may fail closed after the swap */ }
      expect(hooks.verifyDirs.length, "verify-pack directory was never created").toBeGreaterThan(0);
      expect(hooks.verifySwaps.length, "verify-pack directory was not swapped before removal").toBeGreaterThan(0);
      for (const swapped of hooks.verifySwaps) assertUntouched(swapped);
    } finally {
      hooks.restore();
    }
  }, 30_000);

  it("leaves a swapped stage directory and its mode bits untouched at cleanup", async () => {
    const root = makeTemp("cimedic-r29-03-stage-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = sourceRepo(root, "export const v = 1;\n");
    const hooks = installFsHooks();
    try {
      const vcs = createGitVcs({ dataDir });
      const integrationRepo = path.join(dataDir, "repos", "g_stage.git");
      await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
      hooks.armStageSwap.value = true;
      try {
        await vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlob("src/index.ts", "export const v = 2;\n")]);
      } catch { /* cleanup may fail closed after the swap */ }
      expect(hooks.stageSwaps.length, "stage directory was not swapped before removal").toBeGreaterThan(0);
      for (const swapped of hooks.stageSwaps) assertUntouched(swapped);
    } finally {
      hooks.restore();
    }
  }, 30_000);

  it("publishes through the Python-less helper and rejects a short readback without renaming", async () => {
    requireNodePublisher();
    const root = makeTemp("cimedic-r29-03-short-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = sourceRepo(root, "export const payload = 1;\n");
    const vcs = createGitVcs({ dataDir });
    const integrationRepo = path.join(dataDir, "repos", "g_short.git");
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const blob = makeBlob("src/index.ts", "export const payload = '" + "y".repeat(4000) + "';\n");
    await vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlob("src/ok.ts", "export const ok = 1;\n")]);
    setGitPublishInterruptForTests(() => "short");
    await expect(vcs.commitSnapshot(integrationRepo, baseCommit, [blob])).rejects.toThrow(/short write|TAMPERED|pinned publish/i);
    const finalObject = path.join(integrationRepo, "objects", blob.hash.slice(0, 2), blob.hash.slice(2));
    expect(fs.existsSync(finalObject), "truncated object renamed onto the final oid").toBe(false);
    const names = fs.readdirSync(path.join(integrationRepo, "objects"), { recursive: true }).map(String);
    expect(names.filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(names.filter((n) => n.includes(".cimedic-publish.lock"))).toEqual([]);
  }, 30_000);

  it("recovers a publish lock left by a dead holder and then publishes", async () => {
    requireNodePublisher();
    const root = makeTemp("cimedic-r29-03-lock-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = sourceRepo(root, "export const payload = 1;\n");
    const vcs = createGitVcs({ dataDir });
    const integrationRepo = path.join(dataDir, "repos", "g_lock.git");
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const lock = path.join(integrationRepo, "objects", ".cimedic-publish.lock");
    fs.writeFileSync(lock, "pid=2147483646\n", { mode: 0o600 });
    const blob = makeBlob("src/index.ts", "export const payload = 2;\n");
    await vcs.commitSnapshot(integrationRepo, baseCommit, [blob]);
    const finalObject = path.join(integrationRepo, "objects", blob.hash.slice(0, 2), blob.hash.slice(2));
    expect(fs.existsSync(finalObject), "retry after a dead lock did not publish").toBe(true);
    expect(fs.existsSync(lock), "dead holder lock survived the retry").toBe(false);
  }, 30_000);

  it("returns more than 1MiB from the held-dir git helper", async () => {
    requireNodePublisher();
    const root = makeTemp("cimedic-r29-03-stdout-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const line = `item ${"a".repeat(60)}\n`;
    const body = line.repeat(20_000);
    expect(Buffer.byteLength(body)).toBeGreaterThan(1_048_576);
    const { sourceDir, baseCommit } = sourceRepo(root, "export const payload = 1;\n");
    const vcs = createGitVcs({ dataDir });
    const integrationRepo = path.join(dataDir, "repos", "g_stdout.git");
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    const blob = makeBlob("src/big.ts", body);
    const committed = await vcs.commitSnapshot(integrationRepo, baseCommit, [blob]);
    const diff = await vcs.diffText(integrationRepo, baseCommit, committed.resultCommit);
    expect(Buffer.byteLength(diff)).toBeGreaterThan(1_048_576);
  }, 30_000);
});
