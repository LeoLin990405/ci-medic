// Independent git tree hash of a directory's actual content (C1-CON-15, v5): every file except
// `.git/`, ignore rules not applied. Uses a throw-away GIT_DIR/GIT_INDEX_FILE under os.tmpdir(), so
// neither the directory nor any repository is touched.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "./proc.js";

export function treeHashOf(dir: string): string {
  const scratch = mkdtempSync(join(tmpdir(), "c1-tree-"));
  try {
    const env = { ...process.env, GIT_DIR: join(scratch, "repo", ".git"), GIT_INDEX_FILE: join(scratch, "index"), GIT_WORK_TREE: dir };
    const init = run("git", ["init", "--quiet", join(scratch, "repo")], { env: { ...process.env } });
    if (init.code !== 0) throw new Error(`git init failed: ${init.stderr}`);
    const add = run("git", ["add", "-A", "-f", "."], { cwd: dir, env });
    if (add.code !== 0) throw new Error(`git add failed: ${add.stderr}`);
    const tree = run("git", ["write-tree"], { cwd: dir, env });
    if (tree.code !== 0) throw new Error(`git write-tree failed: ${tree.stderr}`);
    return tree.stdout.trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
