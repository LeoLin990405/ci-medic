// R33-04: the rename helper anchors BOTH source and destination with dir_fd; a timed-out helper is
// reaped before the disk is inspected; and rollback can only unlink an inode proven to belong to
// this publish (never a foreign file at the same name).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  dirfdMkdir,
  dirfdRenameToParent,
  dirfdUnlinkIfInodeMatches,
} from "../../../src/control/adapters/cli/dirfd-ops.js";

const HELPER = join(import.meta.dirname, "../../../src/control/adapters/cli/dirfd-helper.mjs");

describe("R33-04 both-ends dirfd rename and inode-matched unlink", () => {
  it("uses dir_fd for both rename ends in the exec-replaced rename process", () => {
    const src = readFileSync(HELPER, "utf8");
    expect(src).toContain("src_dir_fd");
    expect(src).toContain("dst_dir_fd");
    expect(src).not.toContain("srcAbs");
    expect(src).toContain("process.execve");
    expect(src).toContain("src_dir_fd=stage_fd");
    expect(src).toContain("dst_dir_fd=parent_fd");
  });

  it("reaps a timed-out rename helper before deciding the destination inode", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r33-04-timeout-"));
    try {
      const parent = join(root, "parent");
      const stage = join(parent, "stage");
      mkdirSync(parent, { mode: 0o700 });
      mkdirSync(stage, { mode: 0o700 });
      const parentId = { dev: lstatSync(parent).dev, ino: lstatSync(parent).ino };
      const stageId = { dev: lstatSync(stage).dev, ino: lstatSync(stage).ino };
      writeFileSync(join(stage, "trace.jsonl"), "NEW\n", { mode: 0o644 });
      const renameMarker = join(root, "rename.completed");
      process.chdir(stage);
      try {
        // R34-05: a rename-completion marker proves the helper timed out AFTER the rename, not
        // because Node/Python startup was slow under parallel suite load.
        dirfdRenameToParent(stageId, parentId, "trace.jsonl", "trace.jsonl", {
          helperTimeoutMs: 4_000,
          stallAfterRenameMs: 60_000,
          renameDoneMarker: renameMarker,
        });
      } finally {
        process.chdir("/");
      }
      expect(readFileSync(renameMarker, "utf8")).toBe("RENAMED");
      expect(readFileSync(join(parent, "trace.jsonl"), "utf8")).toBe("NEW\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("unlinks only the exact staged inode and preserves a foreign file", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r33-04-unlink-"));
    try {
      const dirId = { dev: lstatSync(root).dev, ino: lstatSync(root).ino };
      writeFileSync(join(root, "foreign"), "FOREIGN\n", { mode: 0o644 });
      const foreignId = { dev: lstatSync(join(root, "foreign")).dev, ino: lstatSync(join(root, "foreign")).ino };
      process.chdir(root);
      try {
        expect(() => dirfdUnlinkIfInodeMatches(dirId, "foreign", { dev: 0, ino: 0 })).toThrow(/inode|identity|mismatch|ESTALE/i);
        expect(readFileSync(join(root, "foreign"), "utf8")).toBe("FOREIGN\n");
        dirfdUnlinkIfInodeMatches(dirId, "foreign", foreignId);
      } finally {
        process.chdir("/");
      }
      expect(() => readFileSync(join(root, "foreign"), "utf8")).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("creates a directory with the same verified identity contract", () => {
    const root = mkdtempSync(join(tmpdir(), "cimedic-r33-04-mkdir-"));
    try {
      const dirId = { dev: lstatSync(root).dev, ino: lstatSync(root).ino };
      process.chdir(root);
      try {
        const created = dirfdMkdir(dirId, "child");
        expect(created.dev).toBe(lstatSync(join(root, "child")).dev);
        expect(created.ino).toBe(lstatSync(join(root, "child")).ino);
      } finally {
        process.chdir("/");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 20_000);
});
