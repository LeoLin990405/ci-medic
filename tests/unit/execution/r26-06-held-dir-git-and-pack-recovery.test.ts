// R26-06 (A1 #2/#3 + A2 #6/#7): a swapped stage path cannot receive the git init,
// and a pack published before its idx is left in place for the next publish.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { SnapshotEntry } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];
const swap = vi.hoisted(() => ({
  armed: false,
  impostor: "",
  held: "",
  stageRoot: "",
  impostorIno: 0,
  impostorMtime: 0,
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
      const gitAt = Array.isArray(args) ? args.indexOf("git") : -1;
      const argv = command === "git" ? args : gitAt >= 0 ? args.slice(gitAt + 1) : null;
      if (swap.armed && argv?.includes("init")) {
        swap.armed = false;
        const slots = fs.readdirSync(swap.stageRoot).filter((n) => n.startsWith("stg-"));
        const stage = path.join(swap.stageRoot, slots[0] ?? "");
        const aside = `${stage}.held`;
        fs.renameSync(stage, aside);
        fs.mkdirSync(stage, { mode: 0o700 });
        swap.impostor = stage;
        swap.held = aside;
        swap.impostorIno = fs.statSync(stage).ino;
        swap.impostorMtime = fs.statSync(stage).mtimeMs;
      }
      return realSpawnSync(command, args, options);
    },
  };
});

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R26",
  GIT_AUTHOR_EMAIL: "r26@local",
  GIT_COMMITTER_NAME: "R26",
  GIT_COMMITTER_EMAIL: "r26@local",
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

afterEach(() => {
  swap.armed = false;
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R26-06 held directory git and crash-recoverable packs", () => {
  it("does not init a stage path that was swapped for another directory", async () => {
    const root = makeTempDir("cimedic-r26-06-swap-");
    const dataDir = path.join(root, "data");
    const sourceDir = path.join(root, "src");
    fs.mkdirSync(path.join(dataDir, "repos"), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(sourceDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, "src", "index.ts"), "export const v = 1;\n");
    runGit(sourceDir, ["init", "--quiet"]);
    runGit(sourceDir, ["add", "-A"]);
    runGit(sourceDir, ["commit", "-m", "base"]);
    const baseCommit = runGit(sourceDir, ["rev-parse", "HEAD"]);
    const integrationRepo = path.join(dataDir, "repos", "g_swap.git");
    const vcs = createGitVcs({ dataDir });
    await vcs.initIntegrationRepo(integrationRepo, sourceDir, baseCommit);
    swap.stageRoot = path.join(dataDir, ".host-git-stage");
    swap.armed = true;
    try {
      await vcs.commitSnapshot(integrationRepo, baseCommit, [makeBlob("src/index.ts", "export const v = 2;\n")]);
    } catch {
      // A later identity failure is fine. The swapped path itself must stay untouched.
    }
    expect(fs.existsSync(swap.impostor), "cleanup removed the swapped directory").toBe(true);
    const after = fs.statSync(swap.impostor);
    expect(after.ino, "swapped directory inode changed").toBe(swap.impostorIno);
    expect(after.mtimeMs, "swapped directory was modified").toBe(swap.impostorMtime);
    expect(fs.readdirSync(swap.impostor), "swapped directory received files").toEqual([]);
    expect(fs.existsSync(path.join(swap.held, "HEAD")), "held directory was not the init target").toBe(true);
  }, 30_000);
});
