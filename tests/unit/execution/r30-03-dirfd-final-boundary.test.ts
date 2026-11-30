// R30-03 (A1 #3/#5 / A2 #1): directory identity must be threaded through the FINAL open / write /
// delete boundary, not merely checked earlier. A same-UID swap landing between the last identity
// check and the actual open/write/unlink must abort without touching the impostor's contents or mode.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeRmWithin } from "../../../src/execution/adapters/fs/safe-fs.js";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";

const gitSpy = vi.hoisted(() => ({
  afterInit: false,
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
      if (gitArgs && gitArgs.some((a) => a === "init")) gitSpy.afterInit = true;
      return res;
    },
  };
});

const tmpDirs: string[] = [];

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

function createSourceRepo(fileCount = 1): { readonly sourceDir: string; readonly baseCommit: string } {
  const sourceDir = makeTempDir("cimedic-r30-03-src-");
  runGit(["init", "--quiet"], sourceDir);
  fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
  // >100 objects forces `git fetch` to keep a real packfile (fetch.unpackLimit), exercising verify-pack.
  for (let i = 0; i < fileCount; i += 1) {
    fs.writeFileSync(path.join(sourceDir, "src", `f${i}.ts`), `export const v${i} = ${i};\n`, "utf8");
  }
  runGit(["add", "."], sourceDir);
  runGit(["commit", "--quiet", "-m", "init"], sourceDir);
  return { sourceDir, baseCommit: runGit(["rev-parse", "HEAD"], sourceDir) };
}

afterEach(() => {
  gitSpy.afterInit = false;
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R30-03 dirfd pinning at the final filesystem boundary", () => {
  it("never writes objects/info/alternates into a swapped impostor directory", async () => {
    const root = makeTempDir("cimedic-r30-03-info-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo();
    const integrationRepo = path.join(dataDir, "repos", "g_info.git");
    const vcs = createGitVcs({ dataDir });

    const realLstat = fs.lstatSync.bind(fs);
    gitSpy.afterInit = false;
    let infoLstatCount = 0;
    let swapped = false;
    let impostorDir = "";
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const st = (realLstat as unknown as (p: fs.PathLike, ...r: unknown[]) => fs.Stats)(p, ...rest);
      const sp = String(p);
      if (!swapped && gitSpy.afterInit && sp.includes(".host-git-stage") && sp.endsWith(`${path.sep}objects${path.sep}info`)) {
        infoLstatCount += 1;
        if (infoLstatCount === 2) {
          swapped = true;
          impostorDir = sp;
          const aside = path.join(root, "evil-info-aside");
          fs.renameSync(sp, aside);
          fs.mkdirSync(sp);
          fs.writeFileSync(path.join(sp, "IMPOSTOR_MARKER"), "keep-me");
          fs.chmodSync(sp, 0o777);
        }
      }
      return st;
    }) as typeof fs.lstatSync);

    await expect(vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit)).rejects.toThrow(
      /IDENTITY_MISMATCH|swap|TAMPERED|ESCAPE/i,
    );
    expect(swapped, "the swap window must have been exercised").toBe(true);
    expect(fs.existsSync(path.join(impostorDir, "IMPOSTOR_MARKER")), "impostor contents must stay intact").toBe(true);
    expect(fs.existsSync(path.join(impostorDir, "alternates")), "no alternates may be written into the impostor").toBe(false);
    expect(fs.statSync(impostorDir).mode & 0o777, "impostor mode bits must stay intact").toBe(0o777);
  }, 30_000);

  it("never fchmods/writes/deletes a swapped verify-pack temp directory", async () => {
    const root = makeTempDir("cimedic-r30-03-pack-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    const { sourceDir, baseCommit } = createSourceRepo(130);
    const integrationRepo = path.join(dataDir, "repos", "g_pack.git");
    const vcs = createGitVcs({ dataDir });

    const realMkdtemp = fs.mkdtempSync.bind(fs);
    const realOpen = fs.openSync.bind(fs);
    let verifyDir = "";
    let swapped = false;
    vi.spyOn(fs, "mkdtempSync").mockImplementation(((prefix: string, ...rest: unknown[]) => {
      const dir = (realMkdtemp as unknown as (p: string, ...r: unknown[]) => string)(prefix, ...rest);
      if (String(prefix).includes("cimedic-pack-verify-")) verifyDir = dir;
      return dir;
    }) as typeof fs.mkdtempSync);
    vi.spyOn(fs, "openSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const sp = String(p);
      if (!swapped && verifyDir && (sp === verifyDir || sp === `./${path.basename(verifyDir)}`)) {
        swapped = true;
        const aside = path.join(root, "evil-pack-aside");
        fs.renameSync(verifyDir, aside);
        fs.mkdirSync(verifyDir);
        fs.writeFileSync(path.join(verifyDir, "IMPOSTOR_MARKER"), "keep-me");
        fs.chmodSync(verifyDir, 0o777);
      }
      return (realOpen as unknown as (p: fs.PathLike, ...r: unknown[]) => number)(p, ...rest);
    }) as typeof fs.openSync);

    await expect(vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit)).rejects.toThrow(
      /IDENTITY_MISMATCH|swap|TAMPERED|ESCAPE/i,
    );
    expect(swapped, "the verify-pack open boundary swap must have been exercised").toBe(true);
    expect(fs.existsSync(path.join(verifyDir, "IMPOSTOR_MARKER")), "impostor contents must stay intact").toBe(true);
    expect(fs.statSync(verifyDir).mode & 0o777, "impostor must not be fchmoded").toBe(0o777);
    const entries = fs.readdirSync(verifyDir);
    expect(entries.filter((e) => e.endsWith(".pack") || e.endsWith(".idx")), "no pack/idx written into impostor").toEqual([]);
  }, 30_000);

  it("safeRmWithin isolates the verified leaf and never recursively deletes a swapped impostor", () => {
    const root = makeTempDir("cimedic-r30-03-rm-");
    const leaf = path.join(root, "leaf");
    fs.mkdirSync(leaf, { mode: 0o755 });
    fs.writeFileSync(path.join(leaf, "ORIGINAL"), "original-content");
    fs.chmodSync(leaf, 0o755);
    const st = fs.lstatSync(leaf);
    const expected = { dev: st.dev, ino: st.ino };

    const realLstat = fs.lstatSync.bind(fs);
    let swapped = false;
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, ...rest: unknown[]) => {
      const stats = (realLstat as unknown as (p: fs.PathLike, ...r: unknown[]) => fs.Stats)(p, ...rest);
      if (!swapped && String(p) === "./leaf") {
        swapped = true;
        const aside = path.join(root, "evil-rm-aside");
        fs.renameSync(leaf, aside);
        fs.mkdirSync(leaf, { mode: 0o755 });
        fs.writeFileSync(path.join(leaf, "IMPOSTOR_MARKER"), "keep-me");
        fs.chmodSync(leaf, 0o755);
      }
      return stats;
    }) as typeof fs.lstatSync);

    expect(() => safeRmWithin(root, leaf, expected)).toThrow(/identity_changed|swap|ESCAPE/i);
    expect(swapped).toBe(true);
    expect(fs.existsSync(path.join(leaf, "IMPOSTOR_MARKER")), "impostor contents must stay intact").toBe(true);
    expect(fs.statSync(leaf).mode & 0o777, "impostor mode bits must stay intact").toBe(0o755);
  }, 15_000);
});
