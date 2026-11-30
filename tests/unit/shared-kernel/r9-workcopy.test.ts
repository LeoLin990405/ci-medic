// R9-04: a verified work copy is exactly the tree. A .git entry at any depth is not.
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

it("rejects a .git directory, file, or symlink inside a work copy", async () => {
  const snapshotWorkCopy = await importOrFail<
    (src: string, lockEntry: { scenarios?: Array<{ id?: string; base_tree?: string; trusted_trees?: string[] }> }, scenarioId: string, role: string) => { ok?: boolean; dir?: string }
  >("src/shared-kernel/index.ts", "snapshotWorkCopy");
  const verifyWorkCopy = await importOrFail<
    (lockEntry: { scenarios?: Array<{ id?: string; base_tree?: string }> }, scenarioId: string, dir: string, role: string) => { ok?: boolean }
  >("src/shared-kernel/index.ts", "verifyWorkCopy");
  const treeHashOf = await importOrFail<(dir: string) => string | undefined>("src/shared-kernel/workcopy/index.ts", "treeHashOf");
  const src = mkdtempSync(join(tmpdir(), "c1-r9-work-"));
  writeFileSync(join(src, "note.txt"), "bytes\n");
  const tree = treeHashOf(src);
  expect(tree).toMatch(/^[0-9a-f]{40}$/);
  const compared = mkdtempSync(join(tmpdir(), "c1-r9-git-"));
  writeFileSync(join(compared, "note.txt"), "bytes\n");
  mkdirSync(join(compared, ".git"));
  expect(treeHashOf(compared)).toBe(tree);
  const lock = { scenarios: [{ id: "s", base_tree: tree, trusted_trees: [] as string[] }] };
  const plant = (dir: string, kind: "dir" | "file" | "link"): void => {
    chmodSync(dir, 0o700);
    const nested = join(dir, "nested");
    mkdirSync(nested);
    const target = join(nested, ".git");
    if (kind === "dir") mkdirSync(target);
    else if (kind === "file") writeFileSync(target, "gitdir: nested\n");
    else symlinkSync(join(dir, "note.txt"), target);
  };
  for (const kind of ["dir", "file", "link"] as const) {
    const shot = snapshotWorkCopy(src, lock, "s", "base");
    expect(shot.ok, kind).toBe(true);
    const dir = shot.dir ?? "";
    plant(dir, kind);
    expect(verifyWorkCopy(lock, "s", dir, "base").ok, kind).toBe(false);
  }
});
