// R2: nested .git is not part of the snapshot, and tree names are raw UTF-8 bytes.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const trash: string[] = [];
afterEach(() => {
  for (const root of trash.splice(0)) rmSync(root, { recursive: true, force: true });
});

function oracleHash(dir: string): string {
  const parent = mkdtempSync(join(tmpdir(), "c1-r2-oracle-"));
  trash.push(parent);
  const gitDir = join(parent, "git");
  const init = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "init", "--bare", "--quiet", gitDir], { encoding: "utf8" });
  if (init.status !== 0) throw new Error("git init failed");
  const env = { ...process.env, GIT_DIR: gitDir };
  const hashStdin = (args: string[], input: Buffer): string => {
    const result = spawnSync("git", args, { env, input });
    if (result.status !== 0) throw new Error(result.stderr.toString("utf8"));
    return result.stdout.toString("utf8").trim();
  };
  const line = (mode: string, type: string, hash: string, name: string): { key: Buffer; body: Buffer } => ({
    key: Buffer.from(type === "tree" ? `${name}/` : name, "utf8"),
    body: Buffer.concat([Buffer.from(`${mode} ${type} ${hash}\t`), Buffer.from(name, "utf8"), Buffer.from("\n")]),
  });
  const walk = (current: string): string | undefined => {
    const entries: Array<{ key: Buffer; body: Buffer }> = [];
    for (const name of readdirSync(current)) {
      if (name === ".git") continue;
      const abs = join(current, name);
      const info = lstatSync(abs);
      if (info.isDirectory()) {
        const child = walk(abs);
        if (!child) continue;
        entries.push(line("040000", "tree", child, name));
        continue;
      }
      const hash = hashStdin(
        ["-c", "core.hooksPath=/dev/null", "hash-object", "-w", "--stdin"],
        readFileSync(abs),
      );
      const mode = (info.mode & 0o111) !== 0 ? "100755" : "100644";
      entries.push(line(mode, "blob", hash, name));
    }
    if (entries.length === 0) return undefined;
    entries.sort((a, b) => Buffer.compare(a.key, b.key));
    return hashStdin(["-c", "core.hooksPath=/dev/null", "mktree"], Buffer.concat(entries.map((entry) => entry.body)));
  };
  const hash = walk(dir);
  if (!hash) throw new Error("empty oracle");
  return hash;
}

it("drops a nested .git directory and hashes a non-ASCII file name as UTF-8", async () => {
  const treeHashOf = await importOrFail<(dir: string) => string | undefined>("src/shared-kernel/workcopy/index.ts", "treeHashOf");
  const snapshotWorkCopy = await importOrFail<
    (src: string, lock: { scenarios: Array<{ id: string; base_tree: string }> }, scenario: string, role: string) => { ok?: boolean; dir?: string }
  >("src/shared-kernel/index.ts", "snapshotWorkCopy");
  const src = mkdtempSync(join(tmpdir(), "c1-r2-tree-"));
  trash.push(src);
  mkdirSync(join(src, "nested", ".git"), { recursive: true });
  writeFileSync(join(src, "nested", ".git", "config"), "secret\n");
  writeFileSync(join(src, "nested", "keep.txt"), "kept\n");
  writeFileSync(join(src, "文.txt"), Buffer.from([0xff, 0xfe, 0x61]));
  const hashed = treeHashOf(src);
  expect(hashed).toBe(oracleHash(src));
  const shot = snapshotWorkCopy(src, { scenarios: [{ id: "s", base_tree: hashed ?? "" }] }, "s", "base");
  expect(shot.ok).toBe(true);
  expect(shot.dir).toBeTruthy();
  expect(existsSync(join(shot.dir ?? "", "nested", ".git"))).toBe(false);
  expect(existsSync(join(shot.dir ?? "", "nested", "keep.txt"))).toBe(true);
  expect(existsSync(join(shot.dir ?? "", "文.txt"))).toBe(true);
});
